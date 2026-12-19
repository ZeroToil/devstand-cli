import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  authFilePath,
  configDir,
  getValidStoredAuth,
  loginWithBrowser,
  resolveConfig,
  type CliConfig,
} from '../src/auth';
import {
  claimProduct,
  downloadProduct,
  filenameFromContentDisposition,
  parseContentLength,
  productIdFromIconUrl,
  resolveDownloadPath,
  resolveLibraryItem,
  resolveProductIdFromListing,
  resolveRelease,
  safeFilename,
  type CatalogueListing,
  type DownloadProgress,
  type LibraryItem,
  type Release,
} from '../src/api';
import { formatBytes, parseArgs, renderTable, tokenizeShellLine } from '../src/cli';

function libraryItem(overrides: Partial<LibraryItem>): LibraryItem {
  return {
    entitlementId: 'entitlement',
    productId: 1,
    title: 'Example Plugin',
    slug: 'example-plugin',
    iconUrl: null,
    authorName: 'Author',
    authorHref: '/author',
    isFree: true,
    priceCents: 0,
    source: 'purchase',
    status: 'active',
    acquiredAt: '2025-01-01T00:00:00.000Z',
    latestRelease: null,
    hasDownload: true,
    ...overrides,
  };
}

function release(overrides: Partial<Release>): Release {
  return {
    id: 'release-1',
    version: '1.0.0',
    title: null,
    channel: 'stable',
    publishedAt: '2025-01-01T00:00:00.000Z',
    files: [],
    ...overrides,
  };
}

describe('endpoint configuration', () => {
  test('rejects plaintext non-loopback API URLs', () => {
    expect(() => resolveConfig({ apiUrl: 'http://api.example.com/v1', clientId: 'ds_test' })).toThrow('must use https');
    expect(resolveConfig({ apiUrl: 'http://127.0.0.1:4000/v1', clientId: 'ds_test' }).apiUrl).toBe('http://127.0.0.1:4000/v1');
  });

  test('uses the production endpoints and OAuth client ID by default', () => {
    const config = resolveConfig({});
    expect(config.apiUrl).toBe('https://www.devstand.com/v1');
    expect(config.authUrl).toBe('https://www.devstand.com/oauth/authorize');
    expect(config.clientId).toBe('ds_cli_8k4mN2pQ9vX3rL7w');
  });
});

describe('argument parsing', () => {
  test('parses commands, positional arguments, and flags', () => {
    expect(parseArgs(['download', 'my-plugin', '--release=1.2.3', '--output', 'downloads', '--force'])).toEqual({
      command: 'download',
      positional: ['my-plugin'],
      flags: { release: '1.2.3', output: 'downloads', force: true },
    });
  });

  test('supports short aliases', () => {
    const parsed = parseArgs(['download', 'plugin', '-o', 'out.jar', '-f']);
    expect(parsed.flags.output).toBe('out.jar');
    expect(parsed.flags.force).toBe(true);
  });

  test('parses browse and search flags', () => {
    expect(parseArgs(['browse', '--type', 'plugin', '--limit', '10', '--json'])).toEqual({
      command: 'browse',
      positional: [],
      flags: { type: 'plugin', limit: '10', json: true },
    });
    expect(parseArgs(['search', 'xeno', 'levels'])).toEqual({
      command: 'search',
      positional: ['xeno', 'levels'],
      flags: {},
    });
    expect(parseArgs(['claim', 'easyplacefix', '--json'])).toEqual({
      command: 'claim',
      positional: ['easyplacefix'],
      flags: { json: true },
    });
  });

  test('rejects unknown flags', () => {
    expect(() => parseArgs(['--wat'])).toThrow('Unknown option');
  });
});

describe('interactive shell tokenization', () => {
  test('splits whitespace and preserves quoted spaces', () => {
    expect(tokenizeShellLine('download "my plugin" --output "my downloads"')).toEqual([
      'download',
      'my plugin',
      '--output',
      'my downloads',
    ]);
  });

  test('keeps Windows path backslashes literal', () => {
    expect(tokenizeShellLine('download plugin -o "C:\Users\me\Downloads"')).toEqual([
      'download',
      'plugin',
      '-o',
      'C:\Users\me\Downloads',
    ]);
  });

  test('rejects unclosed quotes', () => {
    expect(() => tokenizeShellLine('download "plugin')).toThrow('Unclosed quote');
  });
});

describe('formatting and pure helpers', () => {
  test('formats bytes using binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.00 KiB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.00 MiB');
  });

  test('renders aligned tables', () => {
    expect(renderTable(['A', 'BB'], [['1', 'x'], ['22', 'y']])).toBe([
      'A   BB',
      '--  --',
      '1   x',
      '22  y',
    ].join('\n'));
  });

  test('parses content disposition filenames', () => {
    expect(filenameFromContentDisposition('attachment; filename="plugin.jar"')).toBe('plugin.jar');
    expect(filenameFromContentDisposition("attachment; filename*=UTF-8''hello%20world.zip")).toBe('hello world.zip');
  });

  test('sanitizes filenames for cross-platform paths', () => {
    expect(safeFilename('a/b\\c:d*e?f"g<h>i|j.jar')).toBe('a-b-c-d-e-f-g-h-i-j.jar');
    expect(safeFilename('CON')).toBe('-CON');
    expect(safeFilename('name.')).toBe('name');
    expect(safeFilename('')).toBe('devstand-download.bin');
  });
});

describe('library and release resolution', () => {
  const items = [
    libraryItem({ productId: 10, slug: 'alpha', title: 'Alpha' }),
    libraryItem({ productId: 20, slug: 'beta-tools', title: 'Beta Tools' }),
  ];

  test('resolves numeric ids and exact slugs', () => {
    expect(resolveLibraryItem(items, '10').slug).toBe('alpha');
    expect(resolveLibraryItem(items, 'beta-tools').productId).toBe(20);
  });

  test('resolves unique partial matches', () => {
    expect(resolveLibraryItem(items, 'tools').productId).toBe(20);
  });

  test('rejects unknown products', () => {
    expect(() => resolveLibraryItem(items, 'missing')).toThrow('No library product matches');
  });

  test('resolves releases by id or version', () => {
    const releases = [release({ id: 'abc', version: '1.0.0' }), release({ id: 'def', version: '1.1.0' })];
    expect(resolveRelease(releases, 'abc')?.version).toBe('1.0.0');
    expect(resolveRelease(releases, '1.1.0')?.id).toBe('def');
  });
});

describe('download paths', () => {
  test('uses the server filename in an output directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'devstand-cli-test-'));
    try {
      expect(await resolveDownloadPath(directory, 'plugin.jar')).toBe(join(directory, 'plugin.jar'));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('downloadProduct', () => {
  let temporaryConfigRoot: string | null = null;
  let previousConfigDir: string | undefined;

  afterEach(async () => {
    if (previousConfigDir === undefined) delete process.env.DEVSTAND_CONFIG_DIR;
    else process.env.DEVSTAND_CONFIG_DIR = previousConfigDir;
    if (temporaryConfigRoot) await rm(temporaryConfigRoot, { recursive: true, force: true });
    temporaryConfigRoot = null;
  });

  test('streams a release file and refuses to overwrite without --force', async () => {
    temporaryConfigRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-download-config-'));
    previousConfigDir = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = temporaryConfigRoot;

    const outputRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-downloads-'));
    const downloadServer = createServer((request, response) => {
      if (request.url !== '/app/library/10/download' || request.headers.authorization !== 'Bearer access-token') {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'content-type': 'application/java-archive',
        'content-disposition': 'attachment; filename="plugin.jar"',
        'content-length': '9',
      });
      response.end('jar-bytes');
    });
    await listen(downloadServer);
    const port = (downloadServer.address() as AddressInfo).port;

    try {
      await mkdir(configDir(), { recursive: true });
      await writeFile(authFilePath(), JSON.stringify({
        version: 1,
        apiUrl: `http://127.0.0.1:${port}`,
        authUrl: 'https://www.devstand.com/oauth/authorize',
        clientId: 'ds_test_client',
        scope: 'profile.read library.read library.download',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 60_000,
        refreshToken: 'refresh-token',
        refreshTokenExpiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }));

      const progressEvents: DownloadProgress[] = [];
      const downloaded = await downloadProduct({
        productId: 10,
        output: outputRoot,
        onProgress: (event) => progressEvents.push(event),
      });
      expect(downloaded.path).toBe(join(outputRoot, 'plugin.jar'));
      expect(downloaded.bytes).toBe(9);
      expect(downloaded.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(progressEvents.length).toBeGreaterThanOrEqual(2);
      expect(progressEvents[0]?.downloadedBytes).toBe(0);
      expect(progressEvents[0]?.totalBytes).toBe(9);
      expect(progressEvents[progressEvents.length - 1]?.downloadedBytes).toBe(9);
      expect(parseContentLength('9')).toBe(9);
      expect(parseContentLength('invalid')).toBeNull();
      expect(await readFile(downloaded.path, 'utf8')).toBe('jar-bytes');
      expect((await readdir(outputRoot)).filter((name) => name.includes('.part-'))).toEqual([]);

      await expect(downloadProduct({ productId: 10, output: outputRoot })).rejects.toThrow('File already exists');
      expect(await readFile(downloaded.path, 'utf8')).toBe('jar-bytes');
    } finally {
      await close(downloadServer);
      await rm(outputRoot, { recursive: true, force: true });
    }
  });

  test('follows a 302 redirect without sending Authorization to the presigned target', async () => {
    temporaryConfigRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-download-config-'));
    previousConfigDir = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = temporaryConfigRoot;

    const outputRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-downloads-'));
    const presignedPath = '/presigned/object.bin';
    let presignedAuthorization: string | undefined;

    const presignedServer = createServer((request, response) => {
      if (request.url !== presignedPath) {
        response.writeHead(404).end();
        return;
      }
      presignedAuthorization = request.headers.authorization;
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="from-b2.bin"',
      });
      response.end('presigned-bytes');
    });
    await listen(presignedServer);
    const presignedPort = (presignedServer.address() as AddressInfo).port;

    const downloadServer = createServer((request, response) => {
      if (request.url !== '/app/library/10/download' || request.headers.authorization !== 'Bearer access-token') {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(302, {
        location: `http://127.0.0.1:${presignedPort}${presignedPath}`,
      });
      response.end();
    });
    await listen(downloadServer);
    const port = (downloadServer.address() as AddressInfo).port;

    try {
      await mkdir(configDir(), { recursive: true, mode: 0o700 });
      await writeFile(authFilePath(), JSON.stringify({
        version: 1,
        apiUrl: `http://127.0.0.1:${port}`,
        authUrl: 'https://www.devstand.com/oauth/authorize',
        clientId: 'ds_test_client',
        scope: 'profile.read library.read library.download',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 60_000,
        refreshToken: 'refresh-token',
        refreshTokenExpiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }));

      const downloaded = await downloadProduct({ productId: 10, output: outputRoot });
      expect(presignedAuthorization).toBeUndefined();
      expect(downloaded.path).toBe(join(outputRoot, 'from-b2.bin'));
      expect(downloaded.bytes).toBe(15);
      expect(await readFile(downloaded.path, 'utf8')).toBe('presigned-bytes');
    } finally {
      await close(downloadServer);
      await close(presignedServer);
      await rm(outputRoot, { recursive: true, force: true });
    }
  });
});

describe('OAuth loopback login and refresh rotation', () => {
  let temporaryConfigRoot: string | null = null;
  let previousConfigDir: string | undefined;

  afterEach(async () => {
    if (previousConfigDir === undefined) delete process.env.DEVSTAND_CONFIG_DIR;
    else process.env.DEVSTAND_CONFIG_DIR = previousConfigDir;
    if (temporaryConfigRoot) await rm(temporaryConfigRoot, { recursive: true, force: true });
    temporaryConfigRoot = null;
  });

  test('stores login tokens and rotates the refresh token', async () => {
    temporaryConfigRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-auth-'));
    previousConfigDir = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = temporaryConfigRoot;

    const tokenRequests: URLSearchParams[] = [];
    const tokenServer = createServer((request, response) => {
      if (request.method !== 'POST' || request.url !== '/oauth/token') {
        response.writeHead(404).end();
        return;
      }
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        tokenRequests.push(new URLSearchParams(body));
        const index = tokenRequests.length;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          access_token: `access-${index}`,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: `refresh-${index}`,
          scope: 'profile.read library.read library.download',
        }));
      });
    });
    await listen(tokenServer);
    const port = (tokenServer.address() as AddressInfo).port;

    const config: CliConfig = {
      apiUrl: `http://127.0.0.1:${port}`,
      authUrl: 'https://www.devstand.com/oauth/authorize',
      clientId: 'ds_test_client',
    };

    try {
      const loginPromise = loginWithBrowser(config, {
        noOpen: true,
        onAuthorizationUrl(url) {
          const authorize = new URL(url);
          const redirectUri = authorize.searchParams.get('redirect_uri');
          const state = authorize.searchParams.get('state');
          expect(redirectUri).toBeTruthy();
          expect(state).toBeTruthy();
          setTimeout(() => {
            void fetch(`${redirectUri}?code=test-code&state=${state}`);
          }, 10);
        },
      });

      const stored = await loginPromise;
      expect(stored.accessToken).toBe('access-1');
      expect(stored.refreshToken).toBe('refresh-1');
      expect(tokenRequests[0]?.get('grant_type')).toBe('authorization_code');
      expect(tokenRequests[0]?.get('client_secret')).toBeNull();
      expect(tokenRequests[0]?.get('code_verifier')).toBeTruthy();

      const file = authFilePath();
      const saved = JSON.parse(await readFile(file, 'utf8')) as { accessTokenExpiresAt: number };
      saved.accessTokenExpiresAt = Date.now() - 1000;
      await writeFile(file, JSON.stringify(saved));

      const refreshed = await getValidStoredAuth();
      expect(refreshed.accessToken).toBe('access-2');
      expect(refreshed.refreshToken).toBe('refresh-2');
      expect(tokenRequests[1]?.get('grant_type')).toBe('refresh_token');
      expect(tokenRequests[1]?.get('refresh_token')).toBe('refresh-1');
    } finally {
      await close(tokenServer);
    }
  });
});

describe('free product claim', () => {
  let temporaryConfigRoot: string | null = null;
  let previousConfigDir: string | undefined;

  afterEach(async () => {
    if (previousConfigDir === undefined) delete process.env.DEVSTAND_CONFIG_DIR;
    else process.env.DEVSTAND_CONFIG_DIR = previousConfigDir;
    if (temporaryConfigRoot) await rm(temporaryConfigRoot, { recursive: true, force: true });
    temporaryConfigRoot = null;
  });

  test('resolves productId from direct field or iconUrl before searching', async () => {
    expect(productIdFromIconUrl('/cdn/108/icon.webp?v=123')).toBe(108);
    expect(productIdFromIconUrl('/images/default.png')).toBeNull();

    const baseListing: CatalogueListing = {
      href: '/easyplacefix',
      productType: { slug: 'mod', name: 'Mod' },
      title: 'EasyPlaceFix',
      author: 'Dev',
      authorHref: '',
      authorVerified: false,
      tags: [],
      categories: [],
      platforms: '-',
      compatibility: '-',
      release: 'Available',
      price: 'Free',
      priceCents: null,
      isFree: true,
      description: null,
      sortDate: null,
      reviewCount: 0,
      averageRating: null,
    };

    expect(await resolveProductIdFromListing({ ...baseListing, productId: 42 })).toBe(42);
    expect(await resolveProductIdFromListing({ ...baseListing, iconUrl: '/cdn/108/x.webp' })).toBe(108);
  });

  test('calls POST /app/library/:id/claim and surfaces alreadyOwned and API errors', async () => {
    temporaryConfigRoot = await mkdtemp(join(tmpdir(), 'devstand-cli-claim-'));
    previousConfigDir = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = temporaryConfigRoot;

    const server = createServer((request, response) => {
      if (request.method !== 'POST' || request.headers.authorization !== 'Bearer access-token') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      if (request.url === '/app/library/10/claim') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, alreadyOwned: false }));
        return;
      }
      if (request.url === '/app/library/11/claim') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, alreadyOwned: true }));
        return;
      }
      if (request.url === '/app/library/12/claim') {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'Product is not free' }));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Product not found' }));
    });
    await listen(server);
    const port = (server.address() as AddressInfo).port;

    try {
      await mkdir(configDir(), { recursive: true });
      await writeFile(authFilePath(), JSON.stringify({
        version: 1,
        apiUrl: `http://127.0.0.1:${port}`,
        authUrl: 'https://www.devstand.com/oauth/authorize',
        clientId: 'ds_test_client',
        scope: 'profile.read library.read library.download',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 60_000,
        refreshToken: 'refresh-token',
        refreshTokenExpiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }));

      expect(await claimProduct(10)).toEqual({ ok: true, alreadyOwned: false });
      expect(await claimProduct(11)).toEqual({ ok: true, alreadyOwned: true });
      await expect(claimProduct(12)).rejects.toThrow('Product is not free');
      await expect(claimProduct(99)).rejects.toThrow('Product not found');
    } finally {
      await close(server);
    }
  });
});

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
