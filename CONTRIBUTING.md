# Contributing

Thanks for helping. Bug reports, ideas and pull requests are welcome.

## Setup

```bash
corepack enable
pnpm install
pnpm check          # typecheck + Biome + Vitest — must pass before a PR
```

Requirements: macOS, Node.js 22.16+, pnpm 10 (pinned in `package.json`).

Useful commands:

| Command                   |                                                   |
| ------------------------- | ------------------------------------------------- |
| `pnpm orcagram <command>` | Run the CLI from sources (tsx)                    |
| `pnpm orcagram demo`      | Scripted tour with a fake Orca and Telegram       |
| `pnpm test:watch`         | Vitest in watch mode                              |
| `pnpm format`             | Format with Biome                                 |
| `pnpm build`              | Bundle `packages/cli/dist/orcagram.mjs`           |
| `pnpm plugin:validate`    | Rebuild the Orca plugin and validate it with Orca |

The Orca plugin is the folder `packages/orca-plugin` as Orca's catalog installs it (`source.path`): its
`orca-plugin.json` runs the committed `release/worker.mjs`. After changing `packages/orca-plugin` (or what it imports),
run `pnpm --filter @orcagram/orca-plugin build` and commit the worker: a test fails until you do.

To release: raise the version in every `package.json`, `packages/shared/src/version.ts` and
`packages/orca-plugin/orca-plugin.json`, update `CHANGELOG.md` and commit; then run `pnpm plugin:catalog` (it records
that commit in `orca-catalog.json` as Orca computes it), commit the catalog, tag that commit `vX.Y.Z` and push the tag.

To try a change against a real bot without touching your installed copy, point `ORCAGRAM_HOME` at an empty directory
and run `pnpm orcagram init --no-service`, then `pnpm orcagram daemon`.

## Architecture rules

- `packages/core` has no knowledge of Orca, Telegram, SQLite or the file system layout. It talks to the world through
  the ports in `packages/core/src/ports/`. New integrations are new adapters, not branches in the core.
- Every port has an in-memory test double (`@orcagram/core/testing`); the SQLite store passes the same contract tests
  as the memory store (`packages/daemon/test/store-contract.test.ts`).
- User-facing strings live in `packages/core/src/i18n.ts`, in English and Russian.
- Fix root causes. No silenced errors, no dead code, no special cases for one user's setup.

## Pull requests

- One topic per PR, with a test that fails without the change.
- `pnpm check` green.
- Describe the user-visible effect in the PR description; add a line to `CHANGELOG.md` under _Unreleased_.
