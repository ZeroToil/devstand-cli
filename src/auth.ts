import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';

export const DEFAULT_API_URL = 'https://www.devstand.com/v1';
export const DEFAULT_AUTH_URL = 'https://www.devstand.com/oauth/authorize';
export const DEFAULT_CLIENT_ID = 'ds_cli_8k4mN2pQ9vX3rL7w';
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
  const clientId = overrides.clientId ?? stored?.clientId ?? DEFAULT_CLIENT_ID;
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
  const override = process.env.DEVSTAND_CONFIG_DIR?.trim();
  if (override) return override;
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
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = authFilePath();
  const temporary = `${file}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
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

export function openBrowser(url: string): boolean {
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

const DEVSTAND_LOGO_SVG = `<svg width="29" height="36" viewBox="0 0 150.89 184.51" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <linearGradient id="ds-g1" x1="7.7" y1="157.87" x2="60.98" y2="157.87" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f97f1a"/><stop offset="1" stop-color="#ffa61d"/></linearGradient>
    <linearGradient id="ds-g2" x1="112.74" y1="168.42" x2="144.91" y2="168.42" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f97f1a"/><stop offset="1" stop-color="#ffa61d"/></linearGradient>
    <linearGradient id="ds-g3" x1="73.27" y1="155.25" x2="73.27" y2="89.3" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fc7e1a"/><stop offset="1" stop-color="#f03820"/></linearGradient>
    <linearGradient id="ds-g4" x1="6.24" y1="22.24" x2="150.89" y2="22.24" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f97f1a"/><stop offset="1" stop-color="#ffa61d"/></linearGradient>
    <linearGradient id="ds-g5" x1="38.92" y1="86.12" x2="39.85" y2="49.59" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f97f1a"/><stop offset="1" stop-color="#ffa61d"/></linearGradient>
    <linearGradient id="ds-g6" x1="117.22" y1="88.11" x2="118.14" y2="51.58" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f97f1a"/><stop offset="1" stop-color="#ffa61d"/></linearGradient>
  </defs>
  <path fill="url(#ds-g1)" d="m38.85,131.59c-18.23-2.99-33.78,12.55-30.78,30.78,1.81,11.04,10.72,19.95,21.76,21.76,18.23,2.99,33.78-12.55,30.78-30.79-1.81-11.04-10.72-19.95-21.76-21.76Z"/>
  <path fill="url(#ds-g2)" d="m132.51,152.75c-11.74-2.6-21.96,7.62-19.36,19.36,1.31,5.91,6.08,10.69,12,12,11.74,2.6,21.96-7.62,19.36-19.36-1.31-5.91-6.08-10.69-12-12Z"/>
  <path fill="url(#ds-g3)" d="m42.93,92.76h-12.69l-9.68-9.66H0v13.2h17.21l-.03,25.03h33.8l20.56,20.53v13.6h33.84l11.76-11.76h22.8v-37.74h6.6v-13.2H42.93Zm39.19,43.95l-15.34-15.37,15.31-15.37h14.13l-15.34,15.37,15.34,15.37h-14.1Zm33.86,0h-14.13l15.37-15.37h-.03l-15.34-15.37h14.1l15.37,15.37-15.34,15.37Z"/>
  <polygon fill="url(#ds-g4)" points="134.06 0 23.08 0 6.24 22.55 6.24 39.25 11.47 44.48 28.16 44.48 39.42 33.22 50.65 44.45 67.4 44.45 78.63 33.22 89.86 44.45 106.48 44.45 117.71 33.22 128.97 44.48 145.66 44.48 150.89 39.25 150.89 22.55 134.06 0"/>
  <rect fill="url(#ds-g5)" x="34.46" y="47.78" width="9.9" height="38.36"/>
  <rect fill="url(#ds-g6)" x="112.8" y="47.78" width="9.9" height="38.36"/>
</svg>`;

function htmlPage(title: string, body: string, accent: 'success' | 'error' = 'success'): string {
  const titleColor = accent === 'success' ? '#f3f2ee' : '#f87171';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} - Devstand</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:32px;background:#1e1a17;color:#f3f2ee;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased;line-height:1.5}
main{width:100%;max-width:28rem}
.brand{display:inline-flex;align-items:center;gap:14px;color:#f3f2ee;text-decoration:none;font-size:24px;font-weight:600;letter-spacing:-0.025em}
h1{margin:32px 0 0;font-size:22px;font-weight:600;letter-spacing:-0.02em;color:${titleColor}}
p{margin:8px 0 0;font-size:14px;color:#a19890}
.back{margin:20px 0 0;font-size:14px}
.back a{color:#f3f2ee;text-decoration:underline;text-underline-offset:4px}
.back a:hover{color:#ffa61d}
</style>
</head>
<body>
  <main>
    <a class="brand" href="https://www.devstand.com">${DEVSTAND_LOGO_SVG}Devstand</a>
    <h1>${title}</h1>
    <p>${body}</p>
    <p class="back"><a href="https://www.devstand.com">Back to Devstand</a></p>
  </main>
</body>
</html>`;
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
      writeHtml(response, 404, htmlPage('Not found', 'This local server only handles the Devstand sign-in callback.', 'error'));
      return;
    }

    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const returnedState = url.searchParams.get('state');
    if (error) {
      writeHtml(response, 400, htmlPage('Sign-in canceled', 'You can close this tab and return to the terminal.', 'error'));
      rejectCallback(new CliError(`Authorization failed: ${error}`));
      return;
    }
    if (!code || returnedState !== state) {
      writeHtml(response, 400, htmlPage('Invalid sign-in response', 'The callback did not match this login attempt. You can close this tab.', 'error'));
      rejectCallback(new CliError('Invalid OAuth callback. Try signing in again.'));
      return;
    }

    writeHtml(response, 200, htmlPage('Signed in to Devstand', 'You can close this tab and return to the terminal.', 'success'));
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
