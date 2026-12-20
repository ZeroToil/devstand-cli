import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CliError, configDir } from './auth';
import { PALETTE, isRichOutput, renderCard, style, withSpinner } from './ui';

const NPM_LATEST_URL = 'https://registry.npmjs.org/devstand-cli/latest';
const GITHUB_REPO = 'ZeroToil/devstand-cli';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 2500;

const STANDALONE_ASSET_NAMES = new Set([
  'devstand-darwin-arm64',
  'devstand-darwin-x64',
  'devstand-linux-arm64',
  'devstand-linux-x64',
  'devstand-windows-x64.exe',
]);

export type UpdateCache = {
  checkedAt: number;
  latestVersion: string;
};

export type InstallMethod = 'npm' | 'bun' | 'pnpm' | 'standalone' | 'unknown';

export type UpdateCheckContext = {
  command?: string | null;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
  stdoutIsTTY?: boolean;
};

export type UpdateAvailability = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
};

let backgroundRefreshStarted = false;

export function updateCheckFilePath(): string {
  return join(configDir(), 'update-check.json');
}

export function parseVersionCore(raw: string): [number, number, number] | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  const core = trimmed.split('-')[0]?.split('+')[0] ?? '';
  const parts = core.split('.');
  if (parts.length < 1 || parts.length > 3) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    numbers.push(Number(part));
  }
  while (numbers.length < 3) numbers.push(0);
  return [numbers[0]!, numbers[1]!, numbers[2]!];
}

export function isNewerVersion(current: string, latest: string): boolean {
  const currentParts = parseVersionCore(current);
  const latestParts = parseVersionCore(latest);
  if (!currentParts || !latestParts) return false;
  for (let index = 0; index < 3; index += 1) {
    if (latestParts[index]! > currentParts[index]!) return true;
    if (latestParts[index]! < currentParts[index]!) return false;
  }
  return false;
}

export function isCacheFresh(cache: UpdateCache, nowMs = Date.now()): boolean {
  return nowMs - cache.checkedAt < CACHE_TTL_MS;
}

export function shouldSkipUpdateCheck(context: UpdateCheckContext): boolean {
  const env = context.env ?? process.env;
  const noCheck = env.DEVSTAND_NO_UPDATE_CHECK;
  if (noCheck === '1' || noCheck === 'true') return true;
  if (env.CI && env.CI !== '0' && env.CI !== 'false') return true;
  const tty = context.stdoutIsTTY ?? process.stdout.isTTY === true;
  if (!tty) return true;
  if (context.json) return true;
  if (context.command === 'update') return true;
  return false;
}

export function parseUpdateCache(raw: unknown): UpdateCache | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.checkedAt !== 'number' || !Number.isFinite(record.checkedAt)) return null;
  if (typeof record.latestVersion !== 'string' || !record.latestVersion.trim()) return null;
  return { checkedAt: record.checkedAt, latestVersion: record.latestVersion.trim() };
}

export async function readUpdateCache(): Promise<UpdateCache | null> {
  try {
    const text = await readFile(updateCheckFilePath(), 'utf8');
    return parseUpdateCache(JSON.parse(text));
  } catch {
    return null;
  }
}

export async function writeUpdateCache(cache: UpdateCache): Promise<void> {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = updateCheckFilePath();
  await writeFile(file, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type FetchLatestOptions = {
  timeoutMs?: number;
  fetchImpl?: FetchLike;
};

export async function fetchLatestVersionFromNpm(options: FetchLatestOptions = {}): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(NPM_LATEST_URL, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { version?: unknown };
    return typeof body.version === 'string' && body.version.trim() ? body.version.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshUpdateCache(options: FetchLatestOptions = {}): Promise<UpdateCache | null> {
  const latestVersion = await fetchLatestVersionFromNpm(options);
  if (!latestVersion) return null;
  const cache: UpdateCache = { checkedAt: Date.now(), latestVersion };
  try {
    await writeUpdateCache(cache);
  } catch {
    // ignore cache write failures
  }
  return cache;
}

export function availabilityFromCache(
  currentVersion: string,
  cache: UpdateCache | null,
): UpdateAvailability | null {
  if (!cache?.latestVersion) return null;
  return {
    currentVersion,
    latestVersion: cache.latestVersion,
    updateAvailable: isNewerVersion(currentVersion, cache.latestVersion),
  };
}

export function startBackgroundUpdateRefresh(options: FetchLatestOptions = {}): void {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  void refreshUpdateCache(options);
}

export async function primeUpdateCheck(
  currentVersion: string,
  context: UpdateCheckContext,
): Promise<UpdateAvailability | null> {
  if (shouldSkipUpdateCheck(context)) return null;
  const cache = await readUpdateCache();
  if (cache && isCacheFresh(cache)) {
    return availabilityFromCache(currentVersion, cache);
  }
  const availability = availabilityFromCache(currentVersion, cache);
  startBackgroundUpdateRefresh();
  return availability;
}

export async function fetchLatestForUpdate(options: FetchLatestOptions = {}): Promise<string> {
  const cache = await refreshUpdateCache(options);
  if (cache?.latestVersion) return cache.latestVersion;
  throw new CliError('Could not reach the npm registry to check for updates. Try again later.');
}

export function formatPlainUpdateNotice(current: string, latest: string): string {
  return `Update available: ${current} -> ${latest}. Run: devstand update`;
}

export function renderUpdateBanner(current: string, latest: string): string {
  const s = style();
  return renderCard(s.hex(PALETTE.amber).bold(`Update available: ${current} -> ${latest}`), {
    title: 'New version',
    tone: 'amber',
  });
}

export function printUpdateNoticeIfNeeded(availability: UpdateAvailability | null): void {
  if (!availability?.updateAvailable) return;
  if (!isRichOutput(process.stdout)) {
    console.log(formatPlainUpdateNotice(availability.currentVersion, availability.latestVersion));
    return;
  }
  console.log();
  console.log(renderUpdateBanner(availability.currentVersion, availability.latestVersion));
}

function pathLooksStandalone(pathValue: string): boolean {
  const normalized = pathValue.replace(/\\/g, '/');
  const base = basename(normalized);
  if (STANDALONE_ASSET_NAMES.has(base)) return true;
  if (base === 'devstand' || base === 'devstand.exe') {
    return !pathValue.includes('node_modules');
  }
  return false;
}

export function detectInstallMethod(input?: {
  execPath?: string;
  argv1?: string | undefined;
}): InstallMethod {
  const execPath = input?.execPath ?? process.execPath;
  const argv1 = input?.argv1 ?? process.argv[1];
  const haystack = [execPath, argv1].filter(Boolean).join('\n').toLowerCase();

  if (pathLooksStandalone(execPath) || (argv1 && pathLooksStandalone(argv1))) {
    return 'standalone';
  }
  if (haystack.includes('pnpm') || haystack.includes('/.pnpm/')) return 'pnpm';
  if (haystack.includes('.bun/install/global') || haystack.includes('bun/install/global')) return 'bun';
  if (haystack.includes('node_modules')) return 'npm';
  return 'unknown';
}

export function resolveStandaloneAssetName(platform = process.platform, arch = process.arch): string | null {
  if (platform === 'win32') return 'devstand-windows-x64.exe';
  if (platform === 'darwin') return arch === 'arm64' ? 'devstand-darwin-arm64' : 'devstand-darwin-x64';
  if (platform === 'linux') return arch === 'arm64' ? 'devstand-linux-arm64' : 'devstand-linux-x64';
  return null;
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([a-fA-F0-9]{64})\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const name = match[2]!.replace(/^\*/, '').trim();
    map.set(name, hash);
  }
  return map;
}

export function sha256Hex(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function verifySha256(buffer: Uint8Array, expectedHex: string): boolean {
  return sha256Hex(buffer).toLowerCase() === expectedHex.trim().toLowerCase();
}

function releaseBaseUrl(version: string): string {
  const tag = version.startsWith('v') ? version : `v${version}`;
  return `https://github.com/${GITHUB_REPO}/releases/download/${tag}`;
}

export type StandaloneUpdateOptions = {
  latestVersion: string;
  execPath?: string;
  fetchImpl?: FetchLike;
  platform?: NodeJS.Platform;
};

export async function updateStandaloneBinary(options: StandaloneUpdateOptions): Promise<void> {
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const asset = resolveStandaloneAssetName(platform, process.arch);
  if (!asset) {
    throw new CliError('Standalone self-update is not supported on this platform.');
  }

  const baseUrl = releaseBaseUrl(options.latestVersion);
  const fetchImpl = options.fetchImpl ?? fetch;

  const sumsResponse = await fetchImpl(`${baseUrl}/SHA256SUMS.txt`);
  if (sumsResponse.status === 404 || sumsResponse.status === 401 || sumsResponse.status === 403) {
    throw new CliError(
      `Could not download the release binary for v${options.latestVersion} (HTTP ${sumsResponse.status}). ` +
        'Install the latest version with: npm install -g devstand-cli@latest or bun add -g devstand-cli@latest',
    );
  }
  if (!sumsResponse.ok) {
    throw new CliError(
      `Could not download release checksums (HTTP ${sumsResponse.status}). ` +
        'Try: npm install -g devstand-cli@latest or bun add -g devstand-cli@latest',
    );
  }

  const sumsText = await sumsResponse.text();
  const sums = parseSha256Sums(sumsText);
  const expected = sums.get(asset);
  if (!expected) {
    throw new CliError(`Release v${options.latestVersion} does not include ${asset}.`);
  }

  const binaryResponse = await fetchImpl(`${baseUrl}/${asset}`);
  if (binaryResponse.status === 404 || binaryResponse.status === 401 || binaryResponse.status === 403) {
    throw new CliError(
      `Could not download ${asset} for v${options.latestVersion} (HTTP ${binaryResponse.status}). ` +
        'Install the latest version with: npm install -g devstand-cli@latest or bun add -g devstand-cli@latest',
    );
  }
  if (!binaryResponse.ok) {
    throw new CliError(`Could not download ${asset} (HTTP ${binaryResponse.status}).`);
  }

  const binaryBuffer = new Uint8Array(await binaryResponse.arrayBuffer());
  if (!verifySha256(binaryBuffer, expected)) {
    throw new CliError('Downloaded binary failed SHA-256 verification. Update aborted.');
  }

  const targetDir = dirname(execPath);
  await mkdir(targetDir, { recursive: true }).catch(() => undefined);

  if (platform === 'win32') {
    const oldPath = `${execPath}.old`;
    await rm(oldPath, { force: true }).catch(() => undefined);
    const tempPath = join(targetDir, `${asset}.new`);
    await writeFile(tempPath, binaryBuffer);
    try {
      await rename(execPath, oldPath);
    } catch {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw new CliError('Could not replace the running executable. Close other processes using devstand and try again.');
    }
    await rename(tempPath, execPath);
    await rm(oldPath, { force: true }).catch(() => undefined);
    return;
  }

  const tempPath = join(targetDir, `.${basename(execPath)}.update-${process.pid}`);
  await writeFile(tempPath, binaryBuffer, { mode: 0o755 });
  await chmod(tempPath, 0o755).catch(() => undefined);
  await rename(tempPath, execPath);
}

function packageManagerCommand(method: Exclude<InstallMethod, 'standalone' | 'unknown'>): { command: string; args: string[] } {
  switch (method) {
    case 'bun':
      return { command: 'bun', args: ['add', '-g', 'devstand-cli@latest'] };
    case 'pnpm':
      return { command: 'pnpm', args: ['add', '-g', 'devstand-cli@latest'] };
    case 'npm':
    default:
      return { command: 'npm', args: ['install', '-g', 'devstand-cli@latest'] };
  }
}

function packageManagerErrorSummary(stderr: string, stdout: string, maxChars = 480): string {
  const source = stderr.trim() || stdout.trim();
  if (!source) return '';
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const tail = lines.slice(-6).join('\n').trim();
  if (tail.length <= maxChars) return tail;
  return `${tail.slice(0, maxChars).trimEnd()}...`;
}

export function runPackageManagerUpdate(method: Exclude<InstallMethod, 'standalone' | 'unknown'>): Promise<void> {
  const { command, args } = packageManagerCommand(method);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on('error', (error) => reject(error));
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const summary = packageManagerErrorSummary(stderr, stdout);
      const base = `${command} exited with code ${code ?? 'unknown'}.`;
      reject(new CliError(summary ? `${base} ${summary}` : base));
    });
  });
}

export async function runSelfUpdate(currentVersion: string, options: FetchLatestOptions = {}): Promise<void> {
  const latestVersion = await fetchLatestForUpdate(options);
  if (!isNewerVersion(currentVersion, latestVersion)) {
    console.log(`Already up to date (v${currentVersion}).`);
    return;
  }

  const method = detectInstallMethod();
  const rich = isRichOutput(process.stdout);

  if (method === 'standalone') {
    await withSpinner(
      `Downloading devstand v${latestVersion}...`,
      () => updateStandaloneBinary({ latestVersion, fetchImpl: options.fetchImpl }),
      { clearOnSuccess: true },
    );
    if (rich) {
      console.log(renderCard(`Updated to v${latestVersion}. Restart your terminal or run devstand again.`, {
        title: 'Update complete',
        tone: 'success',
      }));
    } else {
      console.log(`Updated to v${latestVersion}.`);
    }
    return;
  }

  const pm: Exclude<InstallMethod, 'standalone' | 'unknown'> =
    method === 'unknown' ? 'npm' : method;

  await withSpinner(
    `Updating devstand-cli to v${latestVersion}...`,
    async () => {
      await runPackageManagerUpdate(pm);
    },
    { clearOnSuccess: true },
  );

  if (rich) {
    console.log(renderCard(`Updated to v${latestVersion}. Restart your terminal if devstand is still on the old version.`, {
      title: 'Update complete',
      tone: 'success',
    }));
  } else {
    console.log(`Updated to v${latestVersion}.`);
  }
}
