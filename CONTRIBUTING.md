# Contributing

Thanks for helping improve `devstand-cli`. This repo is small on purpose: keep changes focused and easy to review.

## Prerequisites

- [Bun](https://bun.sh) 1.4 or newer (primary dev runtime), or Node.js 20 or newer

## Local setup

```sh
git clone https://github.com/ZeroToil/devstand-cli.git
cd devstand-cli
bun install
```

## Checks

Run these before opening a pull request:

```sh
bun run typecheck
bun test
bun run build
```

Optional smoke check after build:

```sh
node dist/cli.js --version
```

## Branch and pull request flow

1. Branch from `main` (for example `cursor/my-change-e2f9` or your own naming convention).
2. Make a focused change with a clear commit message.
3. Ensure `typecheck`, `tests`, and `build` pass.
4. Open a pull request against `main` with a short summary and what you tested.

Bug reports and feature ideas belong in [GitHub Issues](https://github.com/ZeroToil/devstand-cli/issues). Use the issue templates when you can.

Security issues are handled separately. See [SECURITY.md](SECURITY.md).