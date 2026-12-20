import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  availabilityFromCache,
  detectInstallMethod,
  fetchLatestVersionFromNpm,
  isCacheFresh,
  isNewerVersion,
  parseSha256Sums,
  parseUpdateCache,
  parseVersionCore,
  primeUpdateCheck,
  refreshUpdateCache,
  resolveStandaloneAssetName,
  shouldSkipUpdateCheck,
  updateCheckFilePath,
  verifySha256,
  writeUpdateCache,
  type UpdateCache,
} from '../src/update';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

describe('semver comparison', () => {
  test('detects patch and minor upgrades', () => {
    expect(isNewerVersion('0.2.0', '0.2.1')).toBe(true);
    expect(isNewerVersion('0.2.0', '0.3.0')).toBe(true);
    expect(isNewerVersion('0.9.9', '0.10.0')).toBe(true);
  });

  test('treats equal versions as not newer', () => {
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false);
    expect(isNewerVersion('v2.1.3', '2.1.3')).toBe(false);
  });

  test('ignores pre-release suffixes for core comparison', () => {
    expect(parseVersionCore('1.0.0-beta.1')).toEqual([1, 0, 0]);
    expect(isNewerVersion('1.0.0', '1.0.0-beta.1')).toBe(false);
    expect(isNewerVersion('1.0.0-beta.1', '1.0.1')).toBe(true);
  });

  test('returns false for malformed versions', () => {
    expect(parseVersionCore('')).toBeNull();
    expect(parseVersionCore('1.x.0')).toBeNull();
    expect(isNewerVersion('latest', '0.2.1')).toBe(false);
    expect(isNewerVersion('0.2.0', 'nope')).toBe(false);
  });
});

describe('update cache', () => {
  let temporaryConfigRoot: string | null = null;
  let previousConfigDir: string | undefined;

  afterEach(async () => {
    if (previousConfigDir === undefined) delete process.env.DEVSTAND_CONFIG_DIR;
    else process.env.DEVSTAND_CONFIG_DIR = previousConfigDir;
    if (temporaryConfigRoot) await rm(temporaryConfigRoot, { recursive: true, force: true });
    temporaryConfigRoot = null;
  });

  test('reads and writes update-check.json with 24h TTL', async () => {
    temporaryConfigRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-update-cache-'));
    previousConfigDir = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = temporaryConfigRoot;

    const now = 1_700_000_000_000;
    const cache: UpdateCache = { checkedAt: now, latestVersion: '0.2.1' };
    expect(isCacheFresh(cache, now + 1000)).toBe(true);
    expect(isCacheFresh(cache, now + CACHE_TTL_MS - 1)).toBe(true);
    expect(isCacheFresh(cache, now + CACHE_TTL_MS)).toBe(false);

    await writeUpdateCache(cache);
    const parsed = parseUpdateCache(JSON.parse(await readFile(updateCheckFilePath(), 'utf8')));
    expect(parsed).toEqual(cache);
    expect(availabilityFromCache('0.2.0', parsed)?.updateAvailable).toBe(true);
  });

  test('refreshUpdateCache stores npm latest version', async () => {
    temporaryConfigRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-update-cache-'));
    previousConfigDir = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = temporaryConfigRoot;

    const fetchImpl = async () =>
      new Response(JSON.stringify({ version: '9.9.9' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const stored = await refreshUpdateCache({ fetchImpl, timeoutMs: 1000 });
    expect(stored?.latestVersion).toBe('9.9.9');
    const onDisk = parseUpdateCache(JSON.parse(await readFile(updateCheckFilePath(), 'utf8')));
    expect(onDisk?.latestVersion).toBe('9.9.9');
  });
});

describe('skip conditions', () => {
  test('skips in CI, with DEVSTAND_NO_UPDATE_CHECK, non-TTY, --json, and update command', () => {
    expect(shouldSkipUpdateCheck({ env: { CI: 'true' }, json: false, stdoutIsTTY: true })).toBe(true);
    expect(shouldSkipUpdateCheck({ env: { CI: '1' }, stdoutIsTTY: true })).toBe(true);
    expect(shouldSkipUpdateCheck({ env: { DEVSTAND_NO_UPDATE_CHECK: '1' }, stdoutIsTTY: true })).toBe(true);
    expect(shouldSkipUpdateCheck({ env: { DEVSTAND_NO_UPDATE_CHECK: 'true' }, stdoutIsTTY: true })).toBe(true);
    expect(shouldSkipUpdateCheck({ stdoutIsTTY: false })).toBe(true);
    expect(shouldSkipUpdateCheck({ json: true, stdoutIsTTY: true })).toBe(true);
    expect(shouldSkipUpdateCheck({ command: 'update', stdoutIsTTY: true })).toBe(true);
  });

  test('runs in interactive TTY when allowed', () => {
    expect(shouldSkipUpdateCheck({ env: {}, stdoutIsTTY: true, json: false, command: 'library' })).toBe(false);
    expect(shouldSkipUpdateCheck({ env: { CI: '0' }, stdoutIsTTY: true })).toBe(false);
  });
});

describe('install method detection', () => {
  test('detects npm, bun, pnpm, and standalone layouts', () => {
    expect(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/usr/lib/node_modules/devstand-cli/dist/cli.js',
      }),
    ).toBe('npm');

    expect(
      detectInstallMethod({
        execPath: '/Users/me/.bun/bin/bun',
        argv1: '/Users/me/.bun/install/global/node_modules/devstand-cli/dist/cli.js',
      }),
    ).toBe('bun');

    expect(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/Users/me/Library/pnpm/global/5/node_modules/devstand-cli/dist/cli.js',
      }),
    ).toBe('pnpm');

    expect(
      detectInstallMethod({
        execPath: '/opt/devstand-linux-x64',
        argv1: '/opt/devstand-linux-x64',
      }),
    ).toBe('standalone');

    expect(
      detectInstallMethod({
        execPath: 'C:\\bin\\devstand-windows-x64.exe',
        argv1: 'C:\\bin\\devstand-windows-x64.exe',
      }),
    ).toBe('standalone');

    expect(
      detectInstallMethod({
        execPath: '/usr/local/bin/devstand-darwin-arm64',
        argv1: undefined,
      }),
    ).toBe('standalone');
  });
});

describe('standalone asset names', () => {
  test('maps platforms to release asset filenames', () => {
    expect(resolveStandaloneAssetName('linux', 'x64')).toBe('devstand-linux-x64');
    expect(resolveStandaloneAssetName('linux', 'arm64')).toBe('devstand-linux-arm64');
    expect(resolveStandaloneAssetName('darwin', 'arm64')).toBe('devstand-darwin-arm64');
    expect(resolveStandaloneAssetName('darwin', 'x64')).toBe('devstand-darwin-x64');
    expect(resolveStandaloneAssetName('win32', 'x64')).toBe('devstand-windows-x64.exe');
  });
});

describe('SHA256SUMS parsing and verification', () => {
  test('parses GNU style sums and verifies buffers', () => {
    const hello = new TextEncoder().encode('hello');
    const expected = createHash('sha256').update(hello).digest('hex');
    const parsed = parseSha256Sums(`${expected}  devstand-linux-x64\nabe000${'0'.repeat(58)} devstand-darwin-arm64`);
    expect(parsed.get('devstand-linux-x64')).toBe(expected);
    expect(parsed.get('devstand-darwin-arm64')).toBe(`abe000${'0'.repeat(58)}`);
    expect(verifySha256(hello, expected)).toBe(true);
    expect(verifySha256(hello, '0000000000000000000000000000000000000000000000000000000000000000')).toBe(false);
  });
});

describe('npm fetch helper', () => {
  test('returns null on network failures without throwing', async () => {
    const fetchImpl = async () => {
      throw new Error('offline');
    };
    await expect(fetchLatestVersionFromNpm({ fetchImpl, timeoutMs: 50 })).resolves.toBeNull();
  });
});

describe('primeUpdateCheck', () => {
  let temporaryConfigRoot: string | null = null;
  let previousConfigDir: string | undefined;

  afterEach(async () => {
    if (previousConfigDir === undefined) delete process.env.DEVSTAND_CONFIG_DIR;
    else process.env.DEVSTAND_CONFIG_DIR = previousConfigDir;
    if (temporaryConfigRoot) await rm(temporaryConfigRoot, { recursive: true, force: true });
    temporaryConfigRoot = null;
  });

  test('returns cached availability immediately when fresh', async () => {
    temporaryConfigRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-update-prime-'));
    previousConfigDir = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = temporaryConfigRoot;

    await writeUpdateCache({ checkedAt: Date.now(), latestVersion: '0.3.0' });
    const availability = await primeUpdateCheck('0.2.0', {
      command: 'library',
      json: false,
      stdoutIsTTY: true,
      env: {},
    });
    expect(availability?.updateAvailable).toBe(true);
    expect(availability?.latestVersion).toBe('0.3.0');
  });
});