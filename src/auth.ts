import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';

export const DEFAULT_API_URL = 'https://api.devstand.com/v1';
export const DEFAULT_AUTH_URL = 'https://www.devstand.com/oauth/authorize';
export const BUYER_SCOPES = 'profile.read library.read library.download';

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 30 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type CliConfig = {
  apiUrl: string;
  authUrl: string;
  clientId: string;
};

export type StoredAuth = {
  version: 1;
  apiUrl: string;
  authUrl: string;
  clientId: string;
  scope: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  refreshTokenExpiresAt: number;
  createdAt: number;
  updatedAt: number;
};

type TokenResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export class CliError extends Error {}

function normalizeUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliError(`${name} must be a valid URL.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CliError(`${name} must use http or https.`);
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]' || url.hostname.startsWith('127.');
  if (url.protocol === 'http:' && !loopback) {
    throw new CliError(`${name} must use https outside loopback development URLs.`);
  }
  return url.toString().replace(/\/+$/, '');
}

export function endpointOverrides(flags: Record<string, string | boolean>): {
  apiUrl?: string;
  authUrl?: string;
  clientId?: string;
} {
  return {
    apiUrl: stringFlag(flags, 'api-url') ?? process.env.DEVSTAND_API_URL,
    authUrl: stringFlag(flags, 'auth-url') ?? process.env.DEVSTAND_AUTH_URL,
    clientId: stringFlag(flags, 'client-id') ?? process.env.DEVSTAND_CLIENT_ID,
  };
}

export function resolveConfig(
  overrides: { apiUrl?: string; authUrl?: string; clientId?: string },
  stored?: StoredAuth | null,
): CliConfig {
  const clientId = overrides.clientId ?? stored?.clientId ?? '';
  if (!clientId) {
    throw new CliError(
      'No OAuth client ID is configured. Pass --client-id or set DEVSTAND_CLIENT_ID. Register the CLI as a public Devstand app first.',
    );
  }
  return {
    apiUrl: normalizeUrl(overrides.apiUrl ?? stored?.apiUrl ?? DEFAULT_API_URL, 'API URL'),
    authUrl: normalizeUrl(overrides.authUrl ?? stored?.authUrl ?? DEFAULT_AUTH_URL, 'authorize URL'),
    clientId,
  };
}

function stringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function configDir(): string {
  if (platform() === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'devstand-cli');
  }
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'devstand-cli');
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'devstand-cli');
}

export function authFilePath(): string {
  return join(configDir(), 'auth.json');
}

export async function loadStoredAuth(): Promise<StoredAuth | null> {
  let raw: string;
  try {
    raw = await readFile(authFilePath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<StoredAuth>;
    if (
      parsed.version !== 1 ||
      typeof parsed.accessToken !== 'string' ||
      typeof parsed.refreshToken !== 'string' ||
      typeof parsed.accessTokenExpiresAt !== 'number' ||
      typeof parsed.refreshTokenExpiresAt !== 'number' ||
      typeof parsed.clientId !== 'string' ||
      typeof parsed.apiUrl !== 'string' ||
      typeof parsed.authUrl !== 'string'
    ) {
      throw new Error('invalid shape');
    }
    return parsed as StoredAuth;
  } catch {
    throw new CliError(`Stored credentials are corrupted. Run devstand logout, then devstand login again.`);
  }
}

async function saveStoredAuth(auth: StoredAuth): Promise<void> {
  const dir = configDir();
  await mkdir(dir, { recursive: true });
  const file = authFilePath();
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  await chmod(file, 0o600).catch(() => undefined);
}

export async function deleteStoredAuth(): Promise<void> {
  await rm(authFilePath(), { force: true });
}

function base64Url(input: Buffer): string {
  return input.toString('base64url');
}

function generateVerifier(): string {
  return base64Url(randomBytes(48));
}

function challengeForVerifier(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function openBrowser(url: string): boolean {
  const command =
    platform() === 'win32'
      ? 'rundll32'
      : platform() === 'darwin'
        ? 'open'
        : 'xdg-open';
  const args = platform() === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function htmlPage(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui;margin:3rem;line-height:1.5;color:#18181b}main{max-width:32rem;margin:auto}</style></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

function writeHtml(response: import('node:http').ServerResponse, status: number, html: string) {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  response.end(html);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') throw new CliError('Could not start the local login server.');
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function parseErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  if (!text) return `HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(text) as { error?: string; message?: string };
    return parsed.error ?? parsed.message ?? text;
  } catch {
    return text;
  }
}

async function requestToken(apiUrl: string, params: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(`${apiUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  if (!response.ok) {
    throw new CliError(await parseErrorMessage(response));
  }
  const token = (await response.json()) as Partial<TokenResponse>;
  if (
    typeof token.access_token !== 'string' ||
    typeof token.refresh_token !== 'string' ||
    typeof token.expires_in !== 'number' ||
    !Number.isFinite(token.expires_in) ||
    token.expires_in <= 0 ||
    typeof token.scope !== 'string'
  ) {
    throw new CliError('The OAuth server returned an invalid token response.');
  }
  return token as TokenResponse;
}

function storedFromTokenResponse(config: CliConfig, token: TokenResponse, previous?: StoredAuth): StoredAuth {
  const now = Date.now();
  return {
    version: 1,
    apiUrl: config.apiUrl,
    authUrl: config.authUrl,
    clientId: config.clientId,
    scope: token.scope,
    accessToken: token.access_token,
    accessTokenExpiresAt: now + token.expires_in * 1000,
    refreshToken: token.refresh_token,
    refreshTokenExpiresAt: now + REFRESH_TOKEN_TTL_MS,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  };
}

export type LoginOptions = {
  noOpen?: boolean;
  onAuthorizationUrl?: (url: string, opened: boolean) => void;
};

export async function loginWithBrowser(config: CliConfig, options: LoginOptions = {}): Promise<StoredAuth> {
  const verifier = generateVerifier();
  const state = base64Url(randomBytes(24));
  const callbackPath = '/callback';

  let resolveCallback!: (code: string) => void;
  let rejectCallback!: (error: Error) => void;
  const callback = new Promise<string>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== callbackPath) {
      writeHtml(response, 404, htmlPage('Not found', 'This local server only handles the Devstand sign-in callback.'));
      return;
    }

    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const returnedState = url.searchParams.get('state');
    if (error) {
      writeHtml(response, 400, htmlPage('Sign-in canceled', 'You can close this tab and return to the terminal.'));
      rejectCallback(new CliError(`Authorization failed: ${error}`));
      return;
    }
    if (!code || returnedState !== state) {
      writeHtml(response, 400, htmlPage('Invalid sign-in response', 'The callback did not match this login attempt. You can close this tab.'));
      rejectCallback(new CliError('Invalid OAuth callback. Try signing in again.'));
      return;
    }

    writeHtml(response, 200, htmlPage('Signed in to Devstand', 'You can close this tab and return to the terminal.'));
    resolveCallback(code);
  });

  const port = await listen(server);
  const redirectUri = `http://127.0.0.1:${port}${callbackPath}`;
  const authorizationUrl = new URL(config.authUrl);
  authorizationUrl.searchParams.set('response_type', 'code');
  authorizationUrl.searchParams.set('client_id', config.clientId);
  authorizationUrl.searchParams.set('redirect_uri', redirectUri);
  authorizationUrl.searchParams.set('scope', BUYER_SCOPES);
  authorizationUrl.searchParams.set('state', state);
  authorizationUrl.searchParams.set('code_challenge', challengeForVerifier(verifier));
  authorizationUrl.searchParams.set('code_challenge_method', 'S256');

  const opened = options.noOpen ? false : openBrowser(authorizationUrl.toString());
  options.onAuthorizationUrl?.(authorizationUrl.toString(), opened);

  const timeout = setTimeout(() => {
    rejectCallback(new CliError('Login timed out. Run devstand login again.'));
  }, LOGIN_TIMEOUT_MS);

  try {
    const code = await callback;
    const token = await requestToken(config.apiUrl, {
      grant_type: 'authorization_code',
      client_id: config.clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const stored = storedFromTokenResponse(config, token);
    await saveStoredAuth(stored);
    return stored;
  } finally {
    clearTimeout(timeout);
    await closeServer(server);
  }
}

function isExpired(expiresAt: number, bufferMs = 0): boolean {
  return expiresAt <= Date.now() + bufferMs;
}

export async function requireStoredAuth(): Promise<StoredAuth> {
  const stored = await loadStoredAuth();
  if (!stored) throw new CliError('You are not signed in. Run devstand login first.');
  return stored;
}

export async function getValidStoredAuth(): Promise<StoredAuth> {
  const stored = await requireStoredAuth();
  if (!isExpired(stored.accessTokenExpiresAt, ACCESS_TOKEN_EXPIRY_BUFFER_MS)) return stored;
  if (isExpired(stored.refreshTokenExpiresAt)) {
    throw new CliError('Your Devstand session expired. Run devstand login again.');
  }

  const config = resolveConfig({}, stored);
  try {
    const token = await requestToken(config.apiUrl, {
      grant_type: 'refresh_token',
      client_id: config.clientId,
      refresh_token: stored.refreshToken,
    });
    const refreshed = storedFromTokenResponse(config, token, stored);
    await saveStoredAuth(refreshed);
    return refreshed;
  } catch (error) {
    if (error instanceof CliError && /invalid_grant|invalid_client|expired|revoked/i.test(error.message)) {
      const current = await loadStoredAuth().catch(() => null);
      if (
        current &&
        current.refreshToken !== stored.refreshToken &&
        !isExpired(current.accessTokenExpiresAt, ACCESS_TOKEN_EXPIRY_BUFFER_MS)
      ) {
        return current;
      }
      await deleteStoredAuth();
      throw new CliError('Your Devstand session is no longer valid. Run devstand login again.');
    }
    throw error;
  }
}

export async function logoutStoredAuth(): Promise<{ revoked: boolean }> {
  let stored: StoredAuth | null;
  try {
    stored = await loadStoredAuth();
  } catch {
    await deleteStoredAuth();
    return { revoked: false };
  }
  if (!stored) return { revoked: false };

  let revoked = false;
  try {
    const response = await fetch(`${stored.apiUrl}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: stored.refreshToken,
        client_id: stored.clientId,
        token_type_hint: 'refresh_token',
      }).toString(),
    });
    revoked = response.ok;
  } catch {
    revoked = false;
  }
  await deleteStoredAuth();
  return { revoked };
}
