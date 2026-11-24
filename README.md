# devstand-cli

Cross-platform command-line client for the Devstand buyer library. Sign in once in your browser, list products you own, inspect published releases, and download them from the terminal.

The CLI targets the production API by default:

- API: `https://api.devstand.com/v1`
- authorize page: `https://www.devstand.com/oauth/authorize`

## Requirements

For development:

- Bun 1.4 or newer

For use as a standalone binary, no runtime is required after `bun build --compile`.

## OAuth client registration

The CLI is a public OAuth client. Before the first login, a Devstand admin must register it in the internal apps dashboard with:

- client type: **public**
- redirect URI: `http://127.0.0.1/callback`
- scopes: `profile.read`, `library.read`, `library.download`

Public clients have no client secret. Put the generated public client ID in `DEVSTAND_CLIENT_ID`, or pass it once with `--client-id` during login:

```sh
devstand login --client-id ds_...
```

The redirect URI is registered without a port. The backend allows native loopback clients to use a random local callback port.

## Commands

Run `devstand` without arguments to open the interactive shell:

```text
devstand> library
devstand> releases my-plugin
devstand> download my-plugin
devstand> exit
```

The same commands can also be executed directly:

```text
devstand login                 Sign in through your browser
devstand logout                Revoke and remove local credentials
devstand whoami                Show the signed-in profile
devstand library               List products in your buyer library
devstand releases <product>    List published releases for a product
devstand download <product>    Download the latest or selected release
devstand config                Show endpoint and credential configuration
```

Inside the interactive shell, omit the leading `devstand` command. Quotes can be used for values containing spaces; backslashes in Windows paths do not need escaping.

`<product>` can be a numeric product ID, exact slug, or unique partial slug/title. Use `--json` for machine-readable output.

Examples:

```sh
devstand library
devstand releases my-plugin
devstand download my-plugin
devstand download my-plugin --release 1.4.2 --output downloads/
devstand download 42 --release 018f... --output plugin.jar --force
```

## Authentication storage

OAuth uses authorization code flow with PKCE. Tokens are stored in `auth.json` under the per-user config directory:

- Windows: `%APPDATA%/devstand-cli/auth.json`
- macOS: `~/Library/Application Support/devstand-cli/auth.json`
- Linux: `$XDG_CONFIG_HOME/devstand-cli/auth.json` or `~/.config/devstand-cli/auth.json`

The file is written with user-only permissions where the platform supports them. Refresh tokens rotate on every refresh; the CLI stores the replacement before using it. `devstand logout` attempts to revoke the refresh token and always removes local credentials.

Endpoint and client ID values captured at login are stored with the credentials. Later API commands use the stored API origin rather than silently sending tokens to a different origin.

## Configuration

Environment variables:

- `DEVSTAND_CLIENT_ID` - public OAuth client ID
- `DEVSTAND_API_URL` - API base URL for login
- `DEVSTAND_AUTH_URL` - marketplace authorize URL for login
- `DEVSTAND_DEBUG=1` - print stack traces for unexpected errors

Local marketplace development example:

```sh
devstand login \
  --api-url http://localhost:4000/v1 \
  --auth-url http://localhost:3000/oauth/authorize \
  --client-id ds_local_client
```

## Development

```sh
bun install
bun run dev -- --help
bun run typecheck
bun test
```

Build a Node-compatible bundle:

```sh
bun run build
node dist/cli.js --help
```

Build standalone executables:

```sh
bun run build:windows      # dist/devstand-windows-x64.exe
bun run build:linux        # dist/devstand-linux-x64
bun run build:linux:arm64  # dist/devstand-linux-arm64
bun run build:macos        # dist/devstand-darwin-arm64
bun run build:macos:x64    # dist/devstand-darwin-x64
```

`bun run build:exe` builds for the current host target as `dist/devstand`.
