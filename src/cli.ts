#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  CliError,
  DEFAULT_CLIENT_ID,
  authFilePath,
  endpointOverrides,
  loadStoredAuth,
  loginWithBrowser,
  logoutStoredAuth,
  resolveConfig,
} from './auth';
import {
  downloadProduct,
  getLibrary,
  getProfile,
  getReleases,
  resolveLibraryItem,
  resolveRelease,
  type LibraryItem,
  type Release,
} from './api';
import packageJson from '../package.json';

const VERSION = packageJson.version;

type ParsedArgs = {
  command: string | null;
  positional: string[];
  flags: Record<string, string | boolean>;
};

const VALUE_FLAGS = new Set(['api-url', 'auth-url', 'client-id', 'release', 'output']);
const BOOLEAN_FLAGS = new Set(['force', 'help', 'json', 'no-open', 'version']);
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

function printCommandError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`error: ${message}`);
  if (process.env.DEVSTAND_DEBUG && error instanceof Error && error.stack) {
    console.error(error.stack);
  }
}

function interactiveCompleter(line: string): [string[], string] {
  if (line.includes(' ')) return [[], line];
  const commands = ['login', 'logout', 'whoami', 'library', 'releases', 'download', 'config', 'help', 'version', 'exit', 'quit'];
  const hits = commands.filter((command) => command.startsWith(line));
  return [hits.length > 0 ? hits : commands, line];
}

async function runInteractiveShell(): Promise<void> {
  console.log(`Devstand CLI ${VERSION}`);
  console.log('Type `help` for commands, `exit` to quit.');

  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY === true,
    prompt: 'devstand> ',
    completer: interactiveCompleter,
  });

  readline.on('SIGINT', () => {
    console.log('\nUse `exit` or press Ctrl+D to quit.');
    readline.prompt();
  });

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

    try {
      await dispatch(parseArgs(tokens));
    } catch (error) {
      printCommandError(error);
    }
    readline.prompt();
  }
  readline.close();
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

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

function formatDate(value: string | null): string {
  return value ? value.slice(0, 10) : '-';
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

function printReleases(releases: Release[]): void {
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

function helpText(): string {
  return `Devstand CLI ${VERSION}

Usage:
  devstand <command> [options]

Commands:
  login                 Sign in through your browser
  logout                Revoke and remove local credentials
  whoami                Show the signed-in profile
  library               List products in your buyer library
  releases <product>    List published releases for a product
  download <product>    Download the latest or selected release
  config                Show CLI endpoint and credential configuration
  help                  Show this help
  version               Show the CLI version

Product can be a numeric product ID, exact slug, or unique partial slug/title.

Download options:
  --release <id|version>  Download a specific release
  --output, -o <path>     Output file or directory
  --force, -f             Overwrite an existing file

Login options:
  --client-id <id>        Public OAuth client ID override (or DEVSTAND_CLIENT_ID)
  --api-url <url>         API base URL for login (default: https://api.devstand.com/v1)
  --auth-url <url>        Authorize URL for login (default: https://www.devstand.com/oauth/authorize)
  --no-open               Print the sign-in URL instead of opening a browser

After login, API commands use the API origin stored with the credentials.

Other options:
  --json                  Print machine-readable JSON
  --help, -h              Show help
  --version               Show version

Local API example:
  devstand login --api-url http://localhost:4000/v1 --auth-url http://localhost:3000/oauth/authorize --client-id <id>
`;
}

async function commandLogin(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('login does not accept positional arguments.');
  const overrides = endpointOverrides(parsed.flags);
  const stored = await loadStoredAuth();
  const config = resolveConfig(overrides, stored);

  console.log('Starting Devstand sign-in...');
  const auth = await loginWithBrowser(config, {
    noOpen: hasFlag(parsed.flags, 'no-open'),
    onAuthorizationUrl(url, opened) {
      if (opened) console.log('Opened the sign-in page in your browser.');
      console.log(`If the page does not open, visit:\n${url}`);
      console.log('Waiting for authorization...');
    },
  });

  if (hasFlag(parsed.flags, 'json')) {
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
    console.log(`Signed in as ${profile.name} <${profile.email}>.`);
  } catch {
    console.log('Signed in. Run devstand whoami to verify the profile.');
  }
}

async function commandLogout(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('logout does not accept positional arguments.');
  const result = await logoutStoredAuth();
  if (hasFlag(parsed.flags, 'json')) {
    printJson({ signedOut: true, revoked: result.revoked });
  } else if (result.revoked) {
    console.log('Signed out and revoked the refresh token.');
  } else {
    console.log('Removed local credentials. Remote revocation was not confirmed.');
  }
}

async function commandWhoami(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('whoami does not accept positional arguments.');
  const profile = await getProfile();
  if (hasFlag(parsed.flags, 'json')) {
    printJson(profile);
    return;
  }
  console.log(renderTable(['ID', 'NAME', 'EMAIL'], [[profile.id, profile.name, profile.email]]));
}

async function commandLibrary(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('library does not accept positional arguments.');
  const items = await getLibrary();
  if (hasFlag(parsed.flags, 'json')) printJson({ items });
  else printLibrary(items);
}

async function requireProduct(argument: string | undefined): Promise<LibraryItem> {
  if (!argument) throw new CliError('Missing product. Pass a product ID or slug.');
  const items = await getLibrary();
  return resolveLibraryItem(items, argument);
}

async function commandReleases(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 1) throw new CliError('releases accepts one product argument.');
  const item = await requireProduct(parsed.positional[0]);
  const releases = await getReleases(item.productId);
  if (hasFlag(parsed.flags, 'json')) printJson({ product: item, releases });
  else {
    console.log(`${item.title} (${item.slug})`);
    printReleases(releases);
  }
}

async function commandDownload(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 1) throw new CliError('download accepts one product argument.');
  const item = await requireProduct(parsed.positional[0]);
  const releaseQuery = stringFlag(parsed.flags, 'release');
  let releaseId: string | undefined;
  let selectedRelease: Release | null = null;

  if (releaseQuery) {
    const releases = await getReleases(item.productId);
    selectedRelease = resolveRelease(releases, releaseQuery) ?? null;
    releaseId = selectedRelease?.id;
  }

  const result = await downloadProduct({
    productId: item.productId,
    releaseId,
    output: stringFlag(parsed.flags, 'output'),
    force: hasFlag(parsed.flags, 'force'),
  });

  if (hasFlag(parsed.flags, 'json')) {
    printJson({
      product: { id: item.productId, slug: item.slug, title: item.title },
      release: selectedRelease,
      file: result,
    });
    return;
  }
  console.log(`Downloaded ${result.filename} (${formatBytes(result.bytes)})`);
  console.log(result.path);
}

async function commandConfig(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length > 0) throw new CliError('config does not accept positional arguments.');
  const stored = await loadStoredAuth();
  const overrides = endpointOverrides(parsed.flags);
  const config = stored
    ? resolveConfig(overrides, stored)
    : {
        apiUrl: overrides.apiUrl ?? 'https://api.devstand.com/v1',
        authUrl: overrides.authUrl ?? 'https://www.devstand.com/oauth/authorize',
        clientId: overrides.clientId ?? DEFAULT_CLIENT_ID,
      };
  const output = {
    apiUrl: config.apiUrl,
    authUrl: config.authUrl,
    clientId: config.clientId,
    credentialsPath: authFilePath(),
    signedIn: Boolean(stored),
    accessTokenExpiresAt: stored ? new Date(stored.accessTokenExpiresAt).toISOString() : null,
    refreshTokenExpiresAt: stored ? new Date(stored.refreshTokenExpiresAt).toISOString() : null,
  };
  if (hasFlag(parsed.flags, 'json')) {
    printJson(output);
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
    console.log(helpText());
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
    case 'config':
      await commandConfig(parsed);
      return;
    default:
      throw new CliError(`Unknown command "${parsed.command}". Run devstand help.`);
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.length === 0) {
    await runInteractiveShell();
    return;
  }
  const parsed = parseArgs(argv);
  await dispatch(parsed);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolvePath(process.argv[1])).href : null;
const isMain = (import.meta as ImportMeta & { main?: boolean }).main === true || import.meta.url === invokedPath;
if (isMain) {
  main().catch((error) => {
    printCommandError(error);
    process.exitCode = 1;
  });
}
