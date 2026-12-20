#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  CliError,
  DEFAULT_API_URL,
  DEFAULT_AUTH_URL,
  DEFAULT_CLIENT_ID,
  authFilePath,
  endpointOverrides,
  loadStoredAuth,
  loginWithBrowser,
  logoutStoredAuth,
  resolveConfig,
} from './auth';
import {
  claimProduct,
  downloadProduct,
  getCatalogue,
  getLibrary,
  getProfile,
  getReleases,
  marketplaceUrlForHref,
  resolveLibraryItem,
  resolveMarketplaceProduct,
  resolveRelease,
  searchMarketplace,
  type LibraryItem,
  type Release,
} from './api';
import { loadSettings, settingsFilePath } from './settings';
import {
  PALETTE,
  clearScreen,
  createDownloadReporter,
  createSpinner,
  formatBytes,
  formatDate,
  isInteractiveTerminal,
  isRichOutput,
  renderBanner,
  renderCard,
  renderCatalogueView,
  renderConfigCard,
  renderDownloadCompleteCard,
  renderErrorCard,
  renderHelpScreen,
  renderLibraryView,
  renderProfileCard,
  renderReleasesView,
  renderSearchView,
  setColorModePreference,
  style,
  supportsColor,
  symbols,
  withSpinner,
} from './ui';
import { filterAndSortListings, paginateListings, type PriceFilter, type SortMode } from './browser';
import { runInteractiveMenu } from './interactive';
import {
  primeUpdateCheck,
  printUpdateNoticeIfNeeded,
  runSelfUpdate,
  type UpdateAvailability,
} from './update';
import packageJson from '../package.json';

export { formatBytes };

const VERSION = packageJson.version;

type ParsedArgs = {
  command: string | null;
  positional: string[];
  flags: Record<string, string | boolean>;
};

const VALUE_FLAGS = new Set(['api-url', 'auth-url', 'client-id', 'limit', 'output', 'page', 'release', 'sort', 'type']);
const BOOLEAN_FLAGS = new Set(['force', 'free', 'help', 'json', 'no-open', 'paid', 'version']);
const FLAG_ALIASES: Record<string, string> = {
  '-f': 'force',
  '-h': 'help',
  '-o': 'output',
};

export function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = { command: null, positional: [], flags: {} };
  let positionalOnly = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (positionalOnly) {
      result.positional.push(arg);
      continue;
    }
    if (arg === '--') {
      positionalOnly = true;
      continue;
    }

    if (arg.startsWith('--')) {
      const withoutPrefix = arg.slice(2);
      const equals = withoutPrefix.indexOf('=');
      const key = equals === -1 ? withoutPrefix : withoutPrefix.slice(0, equals);
      if (VALUE_FLAGS.has(key)) {
        const inlineValue = equals === -1 ? undefined : withoutPrefix.slice(equals + 1);
        const value = inlineValue ?? argv[++index];
        if (!value) throw new CliError(`Missing value for --${key}.`);
        result.flags[key] = value;
        continue;
      }
      if (BOOLEAN_FLAGS.has(key)) {
        if (equals !== -1) throw new CliError(`--${key} does not accept a value.`);
        result.flags[key] = true;
        continue;
      }
      throw new CliError(`Unknown option --${key}.`);
    }

    if (arg.startsWith('-') && arg !== '-') {
      const key = FLAG_ALIASES[arg];
      if (!key) throw new CliError(`Unknown option ${arg}.`);
      if (VALUE_FLAGS.has(key)) {
        const value = argv[++index];
        if (!value) throw new CliError(`Missing value for ${arg}.`);
        result.flags[key] = value;
      } else {
        result.flags[key] = true;
      }
      continue;
    }

    if (!result.command) result.command = arg;
    else result.positional.push(arg);
  }

  return result;
}

export function tokenizeShellLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  function flush() {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
    }
  }

  for (const character of line) {
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/\s/.test(character)) {
      flush();
      continue;
    }
    current += character;
  }

  if (quote) throw new CliError('Unclosed quote in command input.');
  flush();
  return tokens;
}

function errorHint(message: string): string | undefined {
  if (/unknown command/i.test(message)) return 'Run devstand help to see available commands.';
  if (/not signed in|session/i.test(message)) return 'Run devstand login to authenticate in your browser.';
  if (/no library product matches/i.test(message)) return 'Run devstand library to see owned products.';
  return undefined;
}

function printCommandError(error: unknown, json = false): void {
  const message = error instanceof Error ? error.message : String(error);
  if (json || !isRichOutput(process.stderr)) {
    console.error(`error: ${message}`);
  } else {
    console.error(renderErrorCard(message, errorHint(message)));
  }
  if (process.env.DEVSTAND_DEBUG && error instanceof Error && error.stack) {
    console.error(error.stack);
  }
}

function interactiveCompleter(line: string): [string[], string] {
  if (line.includes(' ')) return [[], line];
  const commands = [
    'login',
    'logout',
    'whoami',
    'library',
    'releases',
    'download',
    'claim',
    'browse',
    'search',
    'config',
    'clear',
    'help',
    'version',
    'update',
    'menu',
    'exit',
    'quit',
  ];
  const hits = commands.filter((command) => command.startsWith(line));
  return [hits.length > 0 ? hits : commands, line];
}

async function runInteractiveShell(options: { canReturnToMenu?: boolean } = {}): Promise<'exit' | 'menu'> {
  const s = style();
  const sym = symbols();
  const rich = isRichOutput(process.stdout);

  if (rich) {
    console.log();
    console.log(renderBanner(VERSION, { subtitle: 'command shell' }));
    console.log(
      s.hex(PALETTE.muted)(
        options.canReturnToMenu
          ? `Type ${s.hex(PALETTE.amber)('help')} for commands, ${s.hex(PALETTE.amber)('menu')} for interactive menu, or ${s.hex(PALETTE.amber)('exit')} to quit.`
          : `Type ${s.hex(PALETTE.amber)('help')} for commands or ${s.hex(PALETTE.amber)('exit')} to quit.`,
      ),
    );
    console.log();
  } else {
    console.log(`Devstand CLI ${VERSION}`);
    console.log('Type `help` for commands, `exit` to quit.');
  }

  const promptText = supportsColor(process.stdout)
    ? `${s.hex(PALETTE.flame).bold('devstand')}${s.hex(PALETTE.amber)('›')} `
    : 'devstand> ';

  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY === true,
    prompt: promptText,
    completer: interactiveCompleter,
  });

  readline.on('SIGINT', () => {
    console.log(`\n${rich ? s.hex(PALETTE.muted)('Use `exit` or press Ctrl+D to quit.') : 'Use `exit` or press Ctrl+D to quit.'}`);
    readline.prompt();
  });

  let outcome: 'exit' | 'menu' = 'exit';
  readline.prompt();
  for await (const line of readline) {
    let tokens: string[];
    try {
      tokens = tokenizeShellLine(line);
    } catch (error) {
      printCommandError(error);
      readline.prompt();
      continue;
    }

    const [command] = tokens;
    if (!command) {
      readline.prompt();
      continue;
    }
    if (command === 'exit' || command === 'quit') break;
    if (command === 'clear') {
      clearScreen();
      readline.prompt();
      continue;
    }
    if (command === 'menu') {
      if (options.canReturnToMenu || isInteractiveTerminal()) {
        outcome = 'menu';
        break;
      }
      console.log(rich ? `${sym.info} Interactive menu requires a TTY.` : 'Interactive menu requires a TTY.');
      readline.prompt();
      continue;
    }

    try {
      const parsed = parseArgs(tokens);
      await dispatch(parsed);
    } catch (error) {
      printCommandError(error);
    }
    readline.prompt();
  }
  readline.close();
  return outcome;
}

async function runInteractiveHome(): Promise<void> {
  if (!isInteractiveTerminal()) {
    await runInteractiveShell({ canReturnToMenu: false });
    return;
  }

  while (true) {
    const exitReason = await runInteractiveMenu(VERSION);
    if (exitReason === 'exit') return;
    const shellExit = await runInteractiveShell({ canReturnToMenu: true });
    if (shellExit === 'exit') return;
  }
}

function hasFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true;
}

function stringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  const renderRow = (row: string[]) =>
    row.map((value, column) => value.padEnd(widths[column]!, ' ')).join('  ').trimEnd();
  return [renderRow(headers), renderRow(widths.map((width) => '-'.repeat(width))), ...rows.map(renderRow)].join('\n');
}

function printLibrary(items: LibraryItem[]): void {
  if (isRichOutput(process.stdout)) {
    console.log(renderLibraryView(items));
    return;
  }
  if (items.length === 0) {
    console.log('Your Devstand library is empty.');
    return;
  }
  console.log(
    renderTable(
      ['ID', 'SLUG', 'TITLE', 'AUTHOR', 'STATUS', 'LATEST', 'DOWNLOAD'],
      items.map((item) => [
        String(item.productId),
        item.slug,
        item.title,
        item.authorName,
        item.status,
        item.latestRelease?.version ?? '-',
        item.hasDownload ? 'yes' : 'no',
      ]),
    ),
  );
}

function printReleases(item: LibraryItem, releases: Release[]): void {
  if (isRichOutput(process.stdout)) {
    console.log(renderReleasesView(item, releases));
    return;
  }
  console.log(`${item.title} (${item.slug})`);
  if (releases.length === 0) {
    console.log('No published downloadable releases were found.');
    return;
  }
  console.log(
    renderTable(
      ['ID', 'VERSION', 'CHANNEL', 'PUBLISHED', 'FILES', 'SIZE'],
      releases.map((release) => [
        release.id,
        release.version,
        release.channel,
        formatDate(release.publishedAt),
        String(release.files.length),
        formatBytes(release.files.reduce((sum, file) => sum + file.sizeBytes, 0)),
      ]),
    ),
  );
}

async function commandLogin(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('login does not accept positional arguments.');
  const json = hasFlag(parsed.flags, 'json');
  const overrides = endpointOverrides(parsed.flags);
  const stored = await loadStoredAuth();
  const config = resolveConfig(overrides, stored);
  const s = style();
  const sym = symbols();
  const rich = !json && isRichOutput(process.stdout);

  if (!json) {
    if (rich) {
      console.log();
      console.log(renderBanner(VERSION, { subtitle: 'browser sign-in' }));
      console.log();
    } else {
      console.log('Starting Devstand sign-in...');
    }
  }

  let auth;
  let waitingSpinner: { stop: () => void } | null = null;
  try {
    auth = await loginWithBrowser(config, {
      noOpen: hasFlag(parsed.flags, 'no-open'),
      onAuthorizationUrl(url, opened) {
        if (json) return;
        if (rich) {
          if (opened) {
            console.log(`${s.hex(PALETTE.success)(sym.success)} Opened the sign-in page in your browser.`);
          }
          console.log(
            renderCard(s.hex(PALETTE.amber)(url), {
              title: 'If the page does not open, visit',
              tone: 'flame',
            }),
          );
          if (isRichOutput(process.stderr)) {
            waitingSpinner = createSpinner('Waiting for authorization in browser...');
          } else {
            console.log('Waiting for authorization...');
          }
        } else {
          if (opened) console.log('Opened the sign-in page in your browser.');
          console.log(`If the page does not open, visit:\n${url}`);
          console.log('Waiting for authorization...');
        }
      },
    });
  } finally {
    if (waitingSpinner) (waitingSpinner as { stop: () => void }).stop();
  }

  if (json) {
    printJson({
      signedIn: true,
      apiUrl: auth.apiUrl,
      clientId: auth.clientId,
      scope: auth.scope,
      credentialsPath: authFilePath(),
    });
    return;
  }

  try {
    const profile = await getProfile();
    if (rich) console.log(renderProfileCard(profile));
    else console.log(`Signed in as ${profile.name} <${profile.email}>.`);
  } catch {
    if (rich) {
      console.log(
        renderCard(`${s.hex(PALETTE.success)(sym.success)} Signed in. Run ${s.hex(PALETTE.amber)('devstand whoami')} to verify your profile.`, {
          title: 'Authenticated',
          tone: 'success',
        }),
      );
    } else {
      console.log('Signed in. Run devstand whoami to verify the profile.');
    }
  }
}

async function commandLogout(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('logout does not accept positional arguments.');
  const json = hasFlag(parsed.flags, 'json');
  const result = await withSpinner('Signing out...', () => logoutStoredAuth(), {
    silent: json,
    clearOnSuccess: true,
  });
  if (json) {
    printJson({ signedOut: true, revoked: result.revoked });
    return;
  }

  const s = style();
  const sym = symbols();
  if (isRichOutput(process.stdout)) {
    if (result.revoked) {
      console.log(
        renderCard(`${s.hex(PALETTE.success)(sym.success)} Signed out and revoked the refresh token.`, {
          title: 'Signed out',
          tone: 'success',
        }),
      );
    } else {
      console.log(
        renderCard(`${s.hex(PALETTE.amber)(sym.warning)} Removed local credentials. Remote revocation was not confirmed.`, {
          title: 'Signed out',
          tone: 'amber',
        }),
      );
    }
  } else if (result.revoked) {
    console.log('Signed out and revoked the refresh token.');
  } else {
    console.log('Removed local credentials. Remote revocation was not confirmed.');
  }
}

async function commandWhoami(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('whoami does not accept positional arguments.');
  const json = hasFlag(parsed.flags, 'json');
  const profile = await withSpinner('Fetching profile...', () => getProfile(), {
    silent: json,
    clearOnSuccess: true,
  });
  if (json) {
    printJson(profile);
    return;
  }
  if (isRichOutput(process.stdout)) {
    console.log(renderProfileCard(profile));
    return;
  }
  console.log(renderTable(['ID', 'NAME', 'EMAIL'], [[profile.id, profile.name, profile.email]]));
}

async function commandLibrary(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('library does not accept positional arguments.');
  const json = hasFlag(parsed.flags, 'json');
  const items = await withSpinner('Loading your Devstand library...', () => getLibrary(), {
    silent: json,
    clearOnSuccess: true,
  });
  if (json) printJson({ items });
  else printLibrary(items);
}

async function requireProduct(argument: string | undefined, silent: boolean): Promise<LibraryItem> {
  if (!argument) throw new CliError('Missing product. Pass a product ID or slug.');
  const items = await withSpinner('Resolving product...', () => getLibrary(), {
    silent,
    clearOnSuccess: true,
  });
  return resolveLibraryItem(items, argument);
}

async function commandReleases(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 1) throw new CliError('releases accepts one product argument.');
  const json = hasFlag(parsed.flags, 'json');
  const item = await requireProduct(parsed.positional[0], json);
  const releases = await withSpinner(`Loading releases for ${item.title}...`, () => getReleases(item.productId), {
    silent: json,
    clearOnSuccess: true,
  });
  if (json) printJson({ product: item, releases });
  else printReleases(item, releases);
}

async function commandClaim(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length !== 1) {
    throw new CliError('claim accepts one product argument. Example: devstand claim easyplacefix');
  }
  const json = hasFlag(parsed.flags, 'json');
  const query = parsed.positional[0]!;
  const product = await withSpinner(
    'Finding product on Devstand...',
    () => resolveMarketplaceProduct(query, stringFlag(parsed.flags, 'api-url')),
    { silent: json, clearOnSuccess: true },
  );
  if (!product.isFree) {
    const pricePart = product.price ? ` (${product.price})` : '';
    throw new CliError(
      `"${product.title}" is a paid product${pricePart}. Purchase it at ${marketplaceUrlForHref(product.href)}.`,
    );
  }

  const claimResult = await withSpinner(
    `Adding ${product.title} to your library...`,
    () => claimProduct(product.productId),
    { silent: json, clearOnSuccess: true },
  );

  if (json) {
    printJson({
      claimed: true,
      alreadyOwned: claimResult.alreadyOwned,
      product: {
        id: product.productId,
        slug: product.slug,
        title: product.title,
      },
    });
    return;
  }

  const s = style();
  const sym = symbols();
  if (isRichOutput(process.stdout)) {
    const message = claimResult.alreadyOwned
      ? `${s.hex(PALETTE.amber)(sym.info)} ${s.bold(product.title)} is already in your library.`
      : `${s.hex(PALETTE.success)(sym.success)} Added ${s.bold(product.title)} to your library.`;
    console.log(
      renderCard(
        `${message}\n${s.hex(PALETTE.muted)(`Run devstand download ${product.slug} to download it.`)}`,
        {
          title: claimResult.alreadyOwned ? 'Already owned' : 'Claimed',
          tone: claimResult.alreadyOwned ? 'amber' : 'success',
        },
      ),
    );
    return;
  }
  console.log(
    claimResult.alreadyOwned
      ? `${product.title} is already in your library.`
      : `Added ${product.title} to your library.`,
  );
}

async function commandDownload(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 1) throw new CliError('download accepts one product argument.');
  const json = hasFlag(parsed.flags, 'json');
  const query = parsed.positional[0];
  if (!query) throw new CliError('Missing product. Pass a product ID or slug.');

  const libraryItems = await withSpinner('Resolving product...', () => getLibrary(), {
    silent: json,
    clearOnSuccess: true,
  });

  let item: LibraryItem | null = null;
  let targetProductId: number;
  let targetSlug: string;
  let targetTitle: string;
  let claimed = false;

  try {
    item = resolveLibraryItem(libraryItems, query);
    targetProductId = item.productId;
    targetSlug = item.slug;
    targetTitle = item.title;
  } catch (libraryError) {
    if (!(libraryError instanceof CliError) || !/No library product matches/i.test(libraryError.message)) {
      throw libraryError;
    }

    const marketplace = await withSpinner(
      'Checking Devstand marketplace...',
      () => resolveMarketplaceProduct(query, stringFlag(parsed.flags, 'api-url')),
      { silent: json, clearOnSuccess: true },
    ).catch(() => null);

    if (!marketplace) throw libraryError;
    if (!marketplace.isFree) {
      const pricePart = marketplace.price ? ` (${marketplace.price})` : '';
      throw new CliError(
        `"${marketplace.title}" is a paid product${pricePart}. Purchase it at ${marketplaceUrlForHref(marketplace.href)}.`,
      );
    }

    const claimResult = await withSpinner(
      `Adding free product ${marketplace.title} to your library...`,
      () => claimProduct(marketplace.productId),
      { silent: json, clearOnSuccess: true },
    );
    claimed = !claimResult.alreadyOwned;
    targetProductId = marketplace.productId;
    targetSlug = marketplace.slug;
    targetTitle = marketplace.title;
  }

  const releaseQuery = stringFlag(parsed.flags, 'release');
  let releaseId: string | undefined;
  let selectedRelease: Release | null = null;

  if (releaseQuery) {
    const releases = await withSpinner(`Finding release ${releaseQuery}...`, () => getReleases(targetProductId), {
      silent: json,
      clearOnSuccess: true,
    });
    selectedRelease = resolveRelease(releases, releaseQuery) ?? null;
    releaseId = selectedRelease?.id;
  }

  const reporter = createDownloadReporter({ label: targetSlug, silent: json });
  let result;
  try {
    result = await downloadProduct({
      productId: targetProductId,
      releaseId,
      output: stringFlag(parsed.flags, 'output'),
      force: hasFlag(parsed.flags, 'force'),
      onProgress: reporter.onProgress,
    });
  } finally {
    reporter.stop();
  }

  if (json) {
    printJson({
      product: { id: targetProductId, slug: targetSlug, title: targetTitle },
      claimed,
      release: selectedRelease,
      file: result,
    });
    return;
  }
  if (isRichOutput(process.stdout)) {
    if (claimed) {
      const s = style();
      const sym = symbols();
      console.log(`${s.hex(PALETTE.success)(sym.success)} Added ${s.bold(targetTitle)} to your library.`);
    }
    console.log(
      renderDownloadCompleteCard({
        filename: result.filename,
        path: result.path,
        bytes: result.bytes,
        elapsedMs: result.elapsedMs,
        releaseVersion: selectedRelease?.version ?? null,
      }),
    );
    return;
  }
  if (claimed) console.log(`Added ${targetTitle} to your library.`);
  console.log(`Downloaded ${result.filename} (${formatBytes(result.bytes)})`);
  console.log(result.path);
}

const VALID_SORTS = new Set<SortMode>(['newest', 'rating', 'price-asc', 'price-desc', 'name']);

async function commandBrowse(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('browse does not accept positional arguments.');
  const json = hasFlag(parsed.flags, 'json');
  const typeFilter = stringFlag(parsed.flags, 'type');
  const sortRaw = stringFlag(parsed.flags, 'sort') as SortMode | undefined;
  if (sortRaw && !VALID_SORTS.has(sortRaw)) {
    throw new CliError(`Invalid --sort value "${sortRaw}". Use newest, rating, price-asc, price-desc, or name.`);
  }
  const freeOnly = hasFlag(parsed.flags, 'free');
  const paidOnly = hasFlag(parsed.flags, 'paid');
  if (freeOnly && paidOnly) {
    throw new CliError('Pass either --free or --paid, not both.');
  }
  const priceFilter: PriceFilter = freeOnly ? 'free' : paidOnly ? 'paid' : 'all';

  const limitRaw = stringFlag(parsed.flags, 'limit');
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    const parsedLimit = Number(limitRaw);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      throw new CliError('--limit must be a positive integer.');
    }
    limit = parsedLimit;
  }

  const pageRaw = stringFlag(parsed.flags, 'page');
  let page = 1;
  if (pageRaw !== undefined) {
    const parsedPage = Number(pageRaw);
    if (!Number.isInteger(parsedPage) || parsedPage <= 0) {
      throw new CliError('--page must be a positive integer.');
    }
    page = parsedPage;
  }

  const listings = await withSpinner(
    'Loading Devstand marketplace...',
    () => getCatalogue({ apiUrl: stringFlag(parsed.flags, 'api-url') }),
    { silent: json, clearOnSuccess: true },
  );
  const filtered = filterAndSortListings(listings, {
    type: typeFilter ?? null,
    price: priceFilter,
    sort: sortRaw ?? 'newest',
  });
  const effectiveSize = limit ?? filtered.length;
  const pageSlice = paginateListings(filtered, page - 1, Math.max(1, effectiveSize));
  const visible = limit !== undefined ? pageSlice.items : filtered;

  if (json) {
    printJson({
      listings: visible,
      total: filtered.length,
      page: limit !== undefined ? pageSlice.page + 1 : 1,
      totalPages: limit !== undefined ? pageSlice.totalPages : 1,
    });
    return;
  }
  if (isRichOutput(process.stdout)) {
    const labels = [
      typeFilter,
      priceFilter !== 'all' ? priceFilter : null,
      sortRaw && sortRaw !== 'newest' ? sortRaw : null,
      limit !== undefined && pageSlice.totalPages > 1 ? `Page ${pageSlice.page + 1}/${pageSlice.totalPages}` : null,
    ].filter(Boolean);
    console.log(
      renderCatalogueView(visible, {
        filterLabel: labels.length > 0 ? labels.join(' · ') : undefined,
        totalCount: filtered.length,
      }),
    );
    return;
  }
  if (visible.length === 0) {
    console.log('No published products were found.');
    return;
  }
  console.log(
    renderTable(
      ['SLUG', 'TITLE', 'TYPE', 'AUTHOR', 'PRICE'],
      visible.map((listing) => [
        listing.href.replace(/^\/+/, ''),
        listing.title,
        listing.productType?.name ?? '-',
        listing.author,
        listing.price || (listing.isFree ? 'Free' : '-'),
      ]),
    ),
  );
}

async function commandSearch(parsed: ParsedArgs): Promise<void> {
  const query = parsed.positional.join(' ').trim();
  if (!query) throw new CliError('Missing search query. Example: devstand search skywars');
  const json = hasFlag(parsed.flags, 'json');

  const result = await withSpinner(
    `Searching Devstand for "${query}"...`,
    () => searchMarketplace(query, { apiUrl: stringFlag(parsed.flags, 'api-url') }),
    { silent: json, clearOnSuccess: true },
  );

  if (json) {
    printJson({ query, ...result });
    return;
  }
  if (isRichOutput(process.stdout)) {
    console.log(renderSearchView(query, result));
    return;
  }
  if (result.products.length === 0 && result.organizations.length === 0) {
    console.log(`No marketplace results found for "${query}".`);
    return;
  }
  if (result.products.length > 0) {
    console.log(
      renderTable(
        ['ID', 'SLUG', 'TITLE', 'AUTHOR'],
        result.products.map((hit) => [hit.id, hit.href.replace(/^\/+/, ''), hit.title, hit.subtitle ?? '-']),
      ),
    );
  }
  if (result.organizations.length > 0) {
    console.log('\nOrganizations:');
    console.log(
      renderTable(
        ['HANDLE', 'NAME'],
        result.organizations.map((org) => [org.href.replace(/^\/+/, ''), org.title]),
      ),
    );
  }
}

async function commandUpdate(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('update does not accept positional arguments.');
  const json = hasFlag(parsed.flags, 'json');
  if (json) throw new CliError('update does not support --json.');
  await runSelfUpdate(VERSION);
}

async function commandConfig(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('config does not accept positional arguments.');
  const stored = await loadStoredAuth();
  const settings = await loadSettings();
  const overrides = endpointOverrides(parsed.flags);
  const config = stored
    ? resolveConfig(overrides, stored)
    : {
        apiUrl: overrides.apiUrl ?? DEFAULT_API_URL,
        authUrl: overrides.authUrl ?? DEFAULT_AUTH_URL,
        clientId: overrides.clientId ?? DEFAULT_CLIENT_ID,
      };
  const output = {
    apiUrl: config.apiUrl,
    authUrl: config.authUrl,
    clientId: config.clientId,
    credentialsPath: authFilePath(),
    settingsPath: settingsFilePath(),
    defaultDownloadDir: settings.defaultDownloadDir,
    colorMode: settings.colorMode,
    clearHistory: settings.clearHistory,
    checkSessionOnStart: settings.checkSessionOnStart,
    signedIn: Boolean(stored),
    accessTokenExpiresAt: stored ? new Date(stored.accessTokenExpiresAt).toISOString() : null,
    refreshTokenExpiresAt: stored ? new Date(stored.refreshTokenExpiresAt).toISOString() : null,
  };
  if (hasFlag(parsed.flags, 'json')) {
    printJson(output);
    return;
  }
  if (isRichOutput(process.stdout)) {
    console.log(renderConfigCard(output));
    return;
  }
  console.log(
    renderTable(
      ['SETTING', 'VALUE'],
      [
        ['apiUrl', output.apiUrl],
        ['authUrl', output.authUrl],
        ['clientId', output.clientId],
        ['credentialsPath', output.credentialsPath],
        ['signedIn', output.signedIn ? 'yes' : 'no'],
        ['accessTokenExpiresAt', output.accessTokenExpiresAt ?? '-'],
        ['refreshTokenExpiresAt', output.refreshTokenExpiresAt ?? '-'],
      ],
    ),
  );
}

async function dispatch(parsed: ParsedArgs): Promise<void> {
  if (hasFlag(parsed.flags, 'version') || parsed.command === 'version') {
    console.log(VERSION);
    return;
  }
  if (hasFlag(parsed.flags, 'help') || !parsed.command || parsed.command === 'help') {
    console.log(renderHelpScreen(VERSION));
    return;
  }

  switch (parsed.command) {
    case 'login':
      await commandLogin(parsed);
      return;
    case 'logout':
      await commandLogout(parsed);
      return;
    case 'whoami':
      await commandWhoami(parsed);
      return;
    case 'library':
      await commandLibrary(parsed);
      return;
    case 'releases':
      await commandReleases(parsed);
      return;
    case 'download':
      await commandDownload(parsed);
      return;
    case 'claim':
      await commandClaim(parsed);
      return;
    case 'browse':
      await commandBrowse(parsed);
      return;
    case 'search':
      await commandSearch(parsed);
      return;
    case 'config':
      await commandConfig(parsed);
      return;
    case 'update':
      await commandUpdate(parsed);
      return;
    case 'shell': {
      const next = await runInteractiveShell({ canReturnToMenu: isInteractiveTerminal() });
      if (next === 'menu' && isInteractiveTerminal()) {
        await runInteractiveHome();
      }
      return;
    }
    default:
      throw new CliError(`Unknown command "${parsed.command}". Run devstand help.`);
  }
}

const COMMANDS_WITHOUT_UPDATE_NOTICE = new Set(['update', 'help', 'version', 'shell']);

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const settings = await loadSettings();
  setColorModePreference(settings.colorMode);
  if (argv.length === 0) {
    await runInteractiveHome();
    return;
  }
  const parsed = parseArgs(argv);
  let updateAvailability: UpdateAvailability | null = null;
  if (!hasFlag(parsed.flags, 'help') && parsed.command !== 'help') {
    updateAvailability = await primeUpdateCheck(VERSION, {
      command: parsed.command,
      json: hasFlag(parsed.flags, 'json'),
    });
  }
  await dispatch(parsed);
  const command = parsed.command ?? (hasFlag(parsed.flags, 'help') ? 'help' : null);
  if (command && !COMMANDS_WITHOUT_UPDATE_NOTICE.has(command)) {
    printUpdateNoticeIfNeeded(updateAvailability);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolvePath(process.argv[1])).href : null;
const isMain = (import.meta as ImportMeta & { main?: boolean }).main === true || import.meta.url === invokedPath;
if (isMain) {
  main().catch((error) => {
    const json = process.argv.includes('--json');
    printCommandError(error, json);
    process.exitCode = 1;
  });
}
