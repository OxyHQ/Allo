# Allo

Encrypted messaging: a 100% Bloom app (`packages/frontend`, web and Android) over AlloSDK's screens, Express + Postgres backend, the Rust OpenMLS engine (`packages/engine`). Agent: `allo`.

## Commands

| Command | Does |
|---|---|
| `bun run lint` | Read-only style and lint checks. |
| `bun run format` | Writes formatting. |
| `bun run typecheck` | Type checks. |
| `bun run test` | Tests. |
| `bun run check` | What CI runs: lint, typecheck and test together, never modifying files. |

Each part of `typecheck` and `test` has its own script (`:backend`, `:sdk`, `:app`), the split CI's jobs run.

```bash
bun install                 # postinstall builds contracts, SDK, shared-types, core, react
bun run dev                 # all packages (dev:backend for one)
bun run build               # all packages
bun run lint:fix            # Biome safe fixes
bun run doctor:oxy          # Oxy dependency checks (also `i18n:check`)
cd packages/frontend && bloom check && bloom test       # the app; `bloom dev web --port 8140` serves it
cd packages/sdk/bloom && bloom check && bloom test      # AlloSDK's Bloom package (needs the engine's test wasm: packages/engine/scripts/build-wasm.sh --test-log)
```

Backend tests need a local Postgres, `ALLO_KT_BIN` (allo-kt) and the engine's test wasm
(`packages/engine/scripts/build-wasm.sh --test-log`); see [`packages/backend/README.md`](packages/backend/README.md).

## Map

- Agent rules by area: [`docs/agent-rules/`](docs/agent-rules/), one file per topic (see Docs below).
- Product and API docs: [`docs/index.mdx`](docs/index.mdx), [`docs/architecture.mdx`](docs/architecture.mdx), [`docs/platform/`](docs/platform/), ADRs in [`docs/adr/`](docs/adr/).
- The app: [`docs/allo-bloom-app.md`](docs/allo-bloom-app.md) (plan and phases), [`frontend-architecture.md`](docs/agent-rules/frontend-architecture.md). Schema decisions: [`packages/backend/src/db/schema/CONVENTIONS.md`](packages/backend/src/db/schema/CONVENTIONS.md).
- Packages: `packages/{frontend,backend,engine,shared-types,core,react,contracts,sdk}`; workspace ids are `@allo/<name>`. `core` and `react` are the retired app's legacy TypeScript stack, used by no app and being deleted. The app is `packages/frontend` (Bloom, `bloom.json`); AlloSDK's screens are `packages/sdk/bloom`.

## Conventions that differ from defaults

- Biome is the only formatter and linter for the TypeScript; add a new guard to `biome.jsonc`. The app is Bloom: `bloom check` is its checker.
- Build UI only from Bloom (`TopToolbar`, `Button`, surfaces, BloomUI); a screen another app could show lives once in AlloSDK (`packages/sdk/bloom`), the app only hosts it. A missing piece is fixed in Bloom (`scripts/ship.sh --wait` on Bloom's `main`), never hand-built here.
- The theme is set once at the app's root and cascades; no literal colours, no shadows, pure flow layout, skeletons never spinners. Strings in `locales/`.
- Row ids are `text` in two shapes (uuid v7 and 24-char hex): never validate an id against one shape. Id-shape rule: [postgres-and-drizzle](https://github.com/OxyHQ/oxy/blob/main/docs/postgres-and-drizzle.md).
- Postgres is the only store; routes go through `db/<domain>/` repositories and never build SQL.
- `oxy.middleware.auth()` takes a token only from a header starting with exactly `"Bearer "`.
- First-party never asks people for permissions: this app acts for a person with `actingFor` on what oxy's first-party registry declares (oxy ADR 0066); permissions, scopes and consent are only for third parties.
- The app builds (CI, the web deploy, the Android build and release) against one commit of each repository it reads by path, `packages/frontend/pins/<Repo>.pin` (`Bloom.pin`, `oxy.pin`; read by `.github/scripts/sdk-pins.sh`), never a moving branch head. oxy's `main` reaches Allo only through the pull request that moves `oxy.pin` (oxy's `dep-pin.yml`, or by hand), whose CI runs first ([the SDK pins](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/build-and-deploy.md#the-sdk-pins)). Bloom's `main` reaches Allo only through the `bloom-pin/main` pull request (`.github/workflows/bloom-pin.yml` calls oxy's): CI runs on it, a migration the new Bloom needs is pushed to it, and allo.you changes only when it merges, by itself once every check is green unless a Bloom changelog fragment in it says `existing: changed` (then a person checks each `opt-in` and merges). An app change that needs a newer Bloom or oxy moves that pin in the same pull request. Why: Bloom #2066 changed the existing bottom bar in place and mention.org's mobile bar broke with no Mention change ([the Bloom pin](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/build-and-deploy.md#the-bloom-pin)).
- The app's version is `bloom.json`'s `app` (`version` and `build` together, versionCode = major × 1,000,000 + minor × 1,000 + patch); Android betas release themselves (`android-release.yml`: after a push that touches the app or daily when the Bloom pin or oxy moved, with a computed version, on Play's beta track), the web after the owner switches `vars.BLOOM_WEB_DEPLOY` on.

## Boundaries

- Never publish to npm from a laptop; merging a version bump to main publishes it ([npm-releases](https://github.com/OxyHQ/oxy/blob/main/docs/npm-releases.md)).
- Never edit a generated migration `.sql` without keeping its `-- oxy:deploy-phase=` marker correct: `pre` is additive, `post` drops or narrows, and the deploy applies both around the rollout.
- Never assert an exact order for rows written within one millisecond in tests; space the writes.
- Ask first before changing the chat transport, MLS or key handling: read [`docs/agent-rules/the-allo-platform.md`](docs/agent-rules/the-allo-platform.md).

## Testing

- Backend change: `bun run typecheck` then the targeted `bun test` file; DB code uses the `*.realdb.test.ts` pattern (each creates its own database).
- App change: `bloom check` and `bloom test` in `packages/frontend`, and the Android Kotlin (`bloom build android --check-only`, under `.android-build/android-check.lock` on the owner's Mac; CI: `app-android.yml`). SDK change: the same in `packages/sdk/bloom`.
- Done means `bun run check` passes (the app's part needs `bloom` on PATH, the backend's a Postgres and `ALLO_KT_BIN`). CI runs the same, split into jobs, in `.github/workflows/ci.yml`.

## PRs and commits

- Branch from `main`, one concern per PR, squash-merge with `gh pr merge <n> --squash`. Allo has no merge queue.
- The shared checkouts (`~/Developer/OxyHQ/{Bloom,Mention,oxy,Allo}` on `main`; Gemies, Peable and FAIRWallet on `bloom`) are read-only mirrors of origin: nobody edits, commits, stashes or syncs there; all work happens in a worktree. One LaunchAgent, Bloom's `scripts/update-mirrors.sh` (installed once with `bash ~/Developer/OxyHQ/Bloom/scripts/install-mirror-updater.sh`), fetches and fast-forwards them every minute; a mirror with local changes, on another branch or not fast-forwardable is left untouched and named in `~/Developer/OxyHQ/MIRRORS-STUCK.txt` (move that work to a worktree). Why: agents who edited or synced the shared trees by hand left stale copies that silently undid published fixes.
- No archives: never save a branch or a worktree as a bundle, patch or copy. An unmerged branch is either still useful (it gets a pull request) or superseded or abandoned (it is deleted). Why: archives piled up as unread copies (25 GB) nobody restored.
- Org-wide git, PR, naming and security standards: [OxyHQ/engineering](https://github.com/OxyHQ/engineering/blob/main/AGENTS.md).

## Secrets

`DATABASE_URL` and signing keys come from the environment / GitHub secrets and ECS task config. Never print or commit them. Android release signing uses `OXY_UPLOAD_*` Gradle properties, never the repo.

A secret lives only in the environment, SSM or GitHub secrets: never in a file, script, doc, test or example (a test that needs a key-shaped value builds it at runtime). `scripts/check-secret-scan.mjs` refuses one on push and in CI, and GitHub push protection on the server; never bypass either. If one leaks, rotate it first, then clean up.

## Docs

Moved-out rules, read before changing the area:

- [`deployment.md`](docs/agent-rules/deployment.md): ECS deploy, migrations phases, boot gate, the web app's Worker and the Android release.
- [`tooling-and-ci.md`](docs/agent-rules/tooling-and-ci.md): Biome, CI and the app's checks.
- [`frontend-architecture.md`](docs/agent-rules/frontend-architecture.md): the Bloom app, a thin host over AlloSDK's screens; theming and checks.
- [`data-storage.md`](docs/agent-rules/data-storage.md): Postgres, id shapes, creation-order caveat.
- [`the-allo-platform.md`](docs/agent-rules/the-allo-platform.md), [`key-features.md`](docs/agent-rules/key-features.md), [`dependency-gotchas.md`](docs/agent-rules/dependency-gotchas.md).
- Oxy-wide: [lint-and-format](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/lint-and-format.md), [build-and-runtime-traps](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/build-and-runtime-traps.md), [gate-writing](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/gate-writing.md), [Bloom app conventions](https://github.com/OxyHQ/Bloom/blob/main/docs/app-conventions.mdx).

Owner: OxyHQ (CODEOWNERS). Last reviewed: 2026-12-16.
