import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import {
  CliError,
  DEFAULT_API_URL,
  DEFAULT_AUTH_URL,
  getValidStoredAuth,
  loadStoredAuth,
  parseErrorMessage,
  resolveConfig,
  type StoredAuth,
} from './auth';

export type Profile = {
  id: string;
  name: string;
  email: string;
  image: string | null;
};

export type LibraryItem = {
  entitlementId: string;
  productId: number;
  title: string;
  slug: string;
  iconUrl: string | null;
  authorName: string;
  authorHref: string;
  isFree: boolean;
  priceCents: number | null;
  source: string;
  status: string;
  acquiredAt: string;
  latestRelease: { id: string; version: string } | null;
  hasDownload: boolean;
};

export type ReleaseFile = {
  id: string;
  filename: string;
  sizeBytes: number;
  contentType: string | null;
};

export type Release = {
  id: string;
  version: string;
  title: string | null;
  channel: string;
  publishedAt: string | null;
  files: ReleaseFile[];
};

async function apiFetch(path: string, init?: RequestInit): Promise<{ response: Response; auth: StoredAuth }> {
  const auth = await getValidStoredAuth();
  const response = await fetch(`${auth.apiUrl}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${auth.accessToken}`,
      ...(init?.headers ?? {}),
    },
  });
  return { response, auth };
}

async function apiJson<T>(path: string): Promise<T> {
  const { response } = await apiFetch(path);
  if (!response.ok) {
    if (response.status === 401) throw new CliError('Your Devstand session was rejected. Run devstand login again.');
    throw new CliError(await parseErrorMessage(response));
  }
  return (await response.json()) as T;
}

export type CatalogueListing = {
  productId?: number;
  href: string;
  productType: { slug: string; name: string } | null;
  title: string;
  author: string;
  authorHref: string;
  authorVerified: boolean;
  iconUrl?: string | null;
  tags: string[];
  categories: string[];
  platforms: string;
  compatibility: string;
  release: string;
  price: string;
  priceCents: number | null;
  isFree: boolean;
  description: string | null;
  sortDate: string | null;
  reviewCount: number;
  averageRating: number | null;
};

export type ClaimProductResult = {
  ok: true;
  alreadyOwned: boolean;
};

export type SearchHit = {
  kind: string;
  id: string;
  title: string;
  subtitle: string | null;
  href: string;
  imageUrl: string | null;
};

export type MarketplaceSearchResult = {
  products: SearchHit[];
  organizations: SearchHit[];
  users: SearchHit[];
};

export function marketplaceUrlForHref(href: string, authUrl = DEFAULT_AUTH_URL): string {
  const origin = new URL(authUrl).origin;
  const normalizedPath = href.startsWith('/') ? href : `/${href}`;
  return `${origin}${normalizedPath}`;
}

export function slugFromHref(href: string): string {
  return href.replace(/^\/+/, '');
}

async function publicApiBase(overrideApiUrl?: string): Promise<string> {
  const stored = await loadStoredAuth().catch(() => null);
  return resolveConfig({ apiUrl: overrideApiUrl ?? process.env.DEVSTAND_API_URL }, stored).apiUrl ?? DEFAULT_API_URL;
}

async function publicApiJson<T>(path: string, apiUrlOverride?: string): Promise<T> {
  const baseUrl = await publicApiBase(apiUrlOverride);
  const response = await fetch(`${baseUrl}${path}`);
  if (!response.ok) {
    throw new CliError(await parseErrorMessage(response));
  }
  return (await response.json()) as T;
}

export async function getCatalogue(options: { type?: string; apiUrl?: string } = {}): Promise<CatalogueListing[]> {
  const params = new URLSearchParams();
  if (options.type?.trim()) params.set('type', options.type.trim());
  const query = params.toString();
  const body = await publicApiJson<{ listings?: CatalogueListing[] }>(
    `/catalogue${query ? `?${query}` : ''}`,
    options.apiUrl,
  );
  return Array.isArray(body.listings) ? body.listings : [];
}

export async function searchMarketplace(
  query: string,
  options: { apiUrl?: string } = {},
): Promise<MarketplaceSearchResult> {
  const trimmed = query.trim();
  if (!trimmed) throw new CliError('Search query is required.');
  if (trimmed.length > 80) throw new CliError('Search query must be 80 characters or shorter.');
  const body = await publicApiJson<Partial<MarketplaceSearchResult>>(
    `/search?q=${encodeURIComponent(trimmed)}`,
    options.apiUrl,
  );
  return {
    products: Array.isArray(body.products) ? body.products : [],
    organizations: Array.isArray(body.organizations) ? body.organizations : [],
    users: Array.isArray(body.users) ? body.users : [],
  };
}

export function productIdFromIconUrl(iconUrl: string | null | undefined): number | null {
  if (!iconUrl) return null;
  const match = /\/cdn\/(\d+)\//.exec(iconUrl);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function resolveProductIdFromListing(
  listing: CatalogueListing,
  apiUrlOverride?: string,
): Promise<number> {
  if (typeof listing.productId === 'number' && Number.isSafeInteger(listing.productId) && listing.productId > 0) {
    return listing.productId;
  }
  const fromIcon = productIdFromIconUrl(listing.iconUrl);
  if (fromIcon) return fromIcon;

  const slug = slugFromHref(listing.href);
  const result = await searchMarketplace(slug, { apiUrl: apiUrlOverride });
  const exact = result.products.find((hit) => slugFromHref(hit.href).toLowerCase() === slug.toLowerCase());
  const parsed = exact ? Number(exact.id) : NaN;
  if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;

  throw new CliError(`Could not determine the numeric product ID for "${listing.title}".`);
}

export type ResolvedMarketplaceProduct = {
  productId: number;
  slug: string;
  title: string;
  isFree: boolean;
  price: string;
  href: string;
  listing?: CatalogueListing;
};

export async function resolveMarketplaceProduct(
  query: string,
  apiUrlOverride?: string,
): Promise<ResolvedMarketplaceProduct> {
  const trimmed = query.trim();
  if (!trimmed) throw new CliError('Product is required.');

  const numericId = Number(trimmed);
  const isNumeric = Number.isInteger(numericId) && numericId > 0;
  const listings = await getCatalogue({ apiUrl: apiUrlOverride });
  const lowered = trimmed.toLowerCase();

  let matched: CatalogueListing | undefined;
  if (isNumeric) {
    matched = listings.find(
      (item) => item.productId === numericId || productIdFromIconUrl(item.iconUrl) === numericId,
    );
    if (!matched) {
      return {
        productId: numericId,
        slug: String(numericId),
        title: `Product #${numericId}`,
        isFree: true,
        price: 'Free',
        href: `/${numericId}`,
      };
    }
  } else {
    matched = listings.find((item) => slugFromHref(item.href).toLowerCase() === lowered);
    if (!matched) {
      const partial = listings.filter(
        (item) =>
          slugFromHref(item.href).toLowerCase().includes(lowered) ||
          item.title.toLowerCase().includes(lowered),
      );
      if (partial.length === 1) {
        matched = partial[0];
      } else if (partial.length > 1) {
        const names = partial.slice(0, 5).map((item) => slugFromHref(item.href)).join(', ');
        throw new CliError(`More than one marketplace product matches "${query}": ${names}`);
      }
    }
  }

  if (!matched) {
    throw new CliError(`No marketplace product matches "${query}". Run devstand search ${query}.`);
  }

  const productId = await resolveProductIdFromListing(matched, apiUrlOverride);
  return {
    productId,
    slug: slugFromHref(matched.href),
    title: matched.title,
    isFree: matched.isFree,
    price: matched.price || (matched.isFree ? 'Free' : ''),
    href: matched.href,
    listing: matched,
  };
}

export async function claimProduct(productId: number): Promise<ClaimProductResult> {
  const { response } = await apiFetch(`/app/library/${productId}/claim`, {
    method: 'POST',
  });
  if (!response.ok) {
    if (response.status === 401) throw new CliError('Your Devstand session was rejected. Run devstand login again.');
    throw new CliError(await parseErrorMessage(response));
  }
  const body = (await response.json()) as { ok?: boolean; alreadyOwned?: boolean };
  return {
    ok: true,
    alreadyOwned: body.alreadyOwned === true,
  };
}

export async function getProfile(): Promise<Profile> {
  return apiJson<Profile>('/app/me');
}

export async function getLibrary(): Promise<LibraryItem[]> {
  const body = await apiJson<{ items: LibraryItem[] }>('/app/library');
  return body.items;
}

export async function getReleases(productId: number): Promise<Release[]> {
  const body = await apiJson<{ releases: Release[] }>(`/app/library/${productId}/releases`);
  return body.releases;
}

export function resolveLibraryItem(items: LibraryItem[], query: string): LibraryItem {
  const trimmed = query.trim();
  if (!trimmed) throw new CliError('Product is required.');

  const numericId = Number(trimmed);
  const lowered = trimmed.toLowerCase();
  const exact = items.filter((item) =>
    Number.isInteger(numericId) && item.productId === numericId
      ? true
      : item.slug.toLowerCase() === lowered,
  );
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new CliError(`More than one product matches "${query}". Use its numeric product ID.`);

  const partial = items.filter(
    (item) => item.slug.toLowerCase().includes(lowered) || item.title.toLowerCase().includes(lowered),
  );
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    const matches = partial.map((item) => `${item.slug} (${item.productId})`).join(', ');
    throw new CliError(`More than one product matches "${query}": ${matches}`);
  }
  throw new CliError(`No library product matches "${query}". Run devstand library to see available products.`);
}

export function resolveRelease(releases: Release[], query: string | undefined): Release | undefined {
  if (!query) return undefined;
  const trimmed = query.trim();
  const matches = releases.filter(
    (release) => release.id === trimmed || release.version.toLowerCase() === trimmed.toLowerCase(),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new CliError(`More than one release matches "${query}". Use the release ID.`);
  throw new CliError(`No release matches "${query}". Run devstand releases for this product.`);
}

export function filenameFromContentDisposition(value: string | null): string | null {
  if (!value) return null;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(value);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return null;
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value);
  return plain?.[1]?.trim() || null;
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname.startsWith('127.')
  );
}

export function validateDownloadRedirectUrl(location: string, baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(location, baseUrl);
  } catch {
    throw new CliError('The download redirect URL is invalid.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CliError('The download redirect URL is invalid.');
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname)) {
    throw new CliError('The download redirect URL is invalid.');
  }
  return url.toString();
}

async function fetchDownloadResponse(apiPath: string): Promise<Response> {
  const auth = await getValidStoredAuth();
  const requestUrl = `${auth.apiUrl}${apiPath}`;
  const initial = await fetch(requestUrl, {
    headers: { authorization: `Bearer ${auth.accessToken}` },
    redirect: 'manual',
  });

  if (initial.status >= 300 && initial.status < 400) {
    const location = initial.headers.get('location');
    if (!location?.trim()) {
      throw new CliError('The download endpoint returned a redirect without a target URL.');
    }
    const targetUrl = validateDownloadRedirectUrl(location, requestUrl);
    const redirected = await fetch(targetUrl);
    if (!redirected.ok) {
      throw new CliError(await parseErrorMessage(redirected));
    }
    return redirected;
  }

  if (!initial.ok) {
    if (initial.status === 401) throw new CliError('Your Devstand session was rejected. Run devstand login again.');
    throw new CliError(await parseErrorMessage(initial));
  }

  return initial;
}

export function safeFilename(filename: string): string {
  const withoutUnsafeCharacters = filename.replace(/[\\/:*?"<>|]/g, '-');
  const withoutControlCharacters = [...withoutUnsafeCharacters]
    .filter((character) => character.charCodeAt(0) >= 32)
    .join('');
  let cleaned = withoutControlCharacters.trim().replace(/[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) cleaned = `-${cleaned}`;
  return cleaned || 'devstand-download.bin';
}

function looksLikeDirectory(path: string): boolean {
  return path.endsWith('/') || path.endsWith('\\');
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function resolveDownloadPath(output: string | undefined, filename: string): Promise<string> {
  const safeName = safeFilename(filename);
  if (!output) return resolve(process.cwd(), safeName);
  const expanded = isAbsolute(output) ? output : resolve(process.cwd(), output);
  if (looksLikeDirectory(output) || (await isExistingDirectory(expanded))) {
    return join(expanded, safeName);
  }
  return expanded;
}

export type DownloadProgress = {
  downloadedBytes: number;
  totalBytes: number | null;
  filename: string;
  elapsedMs: number;
};

export type DownloadedFile = {
  path: string;
  filename: string;
  bytes: number;
  releaseId: string | null;
  elapsedMs: number;
};

export function parseContentLength(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function downloadProduct(input: {
  productId: number;
  releaseId?: string;
  output?: string;
  force?: boolean;
  onProgress?: (progress: DownloadProgress) => void;
}): Promise<DownloadedFile> {
  const query = input.releaseId ? `?release=${encodeURIComponent(input.releaseId)}` : '';
  const response = await fetchDownloadResponse(`/app/library/${input.productId}/download${query}`);

  const filename = safeFilename(
    filenameFromContentDisposition(response.headers.get('content-disposition')) ?? `product-${input.productId}.bin`,
  );
  const totalBytes = parseContentLength(response.headers.get('content-length'));
  const path = await resolveDownloadPath(input.output, filename);
  if (!input.force && (await stat(path).catch(() => null))) {
    throw new CliError(`File already exists: ${path}. Pass --force to overwrite it.`);
  }
  await mkdir(dirname(path), { recursive: true });

  const startedAt = Date.now();
  let bytes = 0;
  input.onProgress?.({ downloadedBytes: 0, totalBytes, filename, elapsedMs: 0 });
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;
      input.onProgress?.({
        downloadedBytes: bytes,
        totalBytes,
        filename,
        elapsedMs: Date.now() - startedAt,
      });
      callback(null, chunk);
    },
  });
  const temporaryPath = `${path}.part-${process.pid}`;

  try {
    if (response.body) {
      const source = Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream);
      await pipeline(source, counter, createWriteStream(temporaryPath));
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      bytes = buffer.byteLength;
      await pipeline(Readable.from(buffer), createWriteStream(temporaryPath));
      input.onProgress?.({
        downloadedBytes: bytes,
        totalBytes: totalBytes ?? bytes,
        filename,
        elapsedMs: Date.now() - startedAt,
      });
    }
    if (input.force) await rm(path, { force: true });
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    path,
    filename,
    bytes,
    releaseId: input.releaseId ?? null,
    elapsedMs: Date.now() - startedAt,
  };
}
