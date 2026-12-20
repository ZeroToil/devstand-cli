# devstand-cli

Cross-platform command-line client for the Devstand buyer library. Sign in in your browser, list products you own, inspect published releases, and download them from the terminal.

Homepage: [devstand.com](https://www.devstand.com) · Developer docs: [devstand.com/developers](https://devstand.com/developers)

## Install

Global install with npm (Node 20 or newer):

```sh
npm install -g devstand-cli
```

Run without installing:

```sh
npx devstand-cli --help
```

The `devstand` command is on your PATH after a global install.

### Standalone binaries

Prebuilt executables for Windows, Linux, and macOS are attached to [GitHub Releases](https://github.com/ZeroToil/devstand-cli/releases). Download the archive for your platform, verify `SHA256SUMS.txt`, and run the binary directly (no Node runtime required).

## Quickstart

```sh
devstand login
devstand whoami
devstand library
devstand releases my-plugin
devstand download my-plugin --output downloads/
```

Run `devstand` with no arguments in an interactive terminal to open the arrow-key menu, browse your library with searchable product and release pickers, and download files with progress feedback. Run `devstand shell` (or select **Command shell** from the menu) for the `devstand>` REPL, where `menu` returns to the interactive menu and `exit` quits.

Styled tables, rounded cards, spinners, and colors automatically turn off when `--json` is passed, `NO_COLOR` is set, `CI` is enabled, or stdout/stderr is piped.

`<product>` can be a numeric product ID, exact slug, or unique partial slug or title. Use `--json` for machine-readable output.

```sh
devstand download my-plugin --release 1.4.2 --output downloads/
devstand download 42 --release 018f... --output plugin.jar --force
```

## Commands

| Command | Description |
| --- | --- |
| `login` | Sign in through your browser |
| `logout` | Revoke and remove local credentials |
| `whoami` | Show the signed-in profile |
| `library` | List products in your buyer library |
| `releases <product>` | List published releases for a product |
| `download <product>` | Download the latest or selected release (auto-claims free products) |
| `claim <product>` | Add a free product to your buyer library |
| `browse` | Browse published products across Devstand |
| `search <query>` | Search products across the Devstand marketplace |
| `config` | Show endpoint and credential configuration |
| `update` | Install the latest published `devstand-cli` release (npm, bun, pnpm, or standalone binary) |
| `shell` | Open the interactive command shell |
| `help` | Show help |
| `version` | Show CLI version |

Download options: `--release`, `--output` / `-o`, `--force` / `-f`.

Browse options: `--type <slug>`, `--sort <newest|rating|price-asc|price-desc|name>`, `--free`, `--paid`, `--page <n>`, `--limit <count>` (works without signing in).

In the interactive menu, **Marketplace → Browse catalog** opens a live paginated browser with arrow-key navigation (`↑`/`↓`), mouse click support, page flipping (`←`/`→`), live search (`/`), type tabs (`t` / `Tab`), price filter (`f`), sort cycling (`s`), claim (`g`), claim & download (`d`) for free products, copy slug (`c`), quick open on `devstand.com` (`o` / `Enter`), and `?` for all shortcuts.

Search works without signing in as well: `devstand search xeno`.

When a newer CLI version is published, the interactive menu and command output can show a short update notice. Run `devstand update` to upgrade, or set `DEVSTAND_NO_UPDATE_CHECK=1` to disable automatic checks.

Login options: `--no-open`, `--client-id`, `--api-url`, `--auth-url`.

Production defaults:

- API: `https://www.devstand.com/v1`
- Authorize: `https://www.devstand.com/oauth/authorize`

The published CLI uses the public Devstand native OAuth client. Override the client ID with `--client-id` or `DEVSTAND_CLIENT_ID` if you run a custom OAuth app.

## Authentication storage

OAuth uses authorization code flow with PKCE. Tokens are stored in `auth.json` under the per-user config directory:

- Windows: `%APPDATA%/devstand-cli/auth.json`
- macOS: `~/Library/Application Support/devstand-cli/auth.json`
- Linux: `$XDG_CONFIG_HOME/devstand-cli/auth.json` or `~/.config/devstand-cli/auth.json`

The config directory and credential file use restrictive permissions where the platform supports them. `devstand logout` attempts to revoke the refresh token and always removes local credentials.

## Configuration

| Variable | Purpose |
| --- | --- |
| `DEVSTAND_CLIENT_ID` | Override the public OAuth client ID |
| `DEVSTAND_API_URL` | API base URL (login and stored with credentials) |
| `DEVSTAND_AUTH_URL` | Marketplace authorize URL for login |
| `DEVSTAND_CONFIG_DIR` | Override the directory for `auth.json` and related local state |
| `DEVSTAND_NO_UPDATE_CHECK` | Set to `1` or `true` to disable automatic update notices |
| `DEVSTAND_DEBUG=1` | Print stack traces for unexpected errors |

Local development example:

```sh
devstand login \
  --api-url http://localhost:4000/v1 \
  --auth-url http://localhost:3000/oauth/authorize \
  --client-id ds_local_client
```

## Development

Requires [Bun](https://bun.sh) 1.4 or newer.

```sh
bun install
bun run dev -- --help
bun run typecheck
bun test
bun run build
node dist/cli.js --version
```

Build standalone executables:

```sh
bun run build:windows
bun run build:linux
bun run build:linux:arm64
bun run build:macos
bun run build:macos:x64
```

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Security

To report a security issue privately, follow [SECURITY.md](SECURITY.md). Do not file public issues for vulnerabilities.

## License

MIT. See [LICENSE](LICENSE).