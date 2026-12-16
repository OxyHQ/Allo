# Lint and CI

**Biome formats and lints the whole repository** (`biome.jsonc` at the root, single quotes, width 100). `bun run lint` is
`biome check .`; `bun run lint:fix` applies Biome's safe fixes and `bun run format` formats. A new guard goes in `biome.jsonc`. The
rules set to `"warn"` in `biome.jsonc` are a baseline of pre-existing violations to tighten, not a statement that they are fine. CI
runs `bun run lint` in the `lint` job. `.git-blame-ignore-revs` lists the mass-format commit
(`git config blame.ignoreRevsFile .git-blame-ignore-revs`).

`bun run check` is what CI runs, never modifying files: lint and the repo's validators, then `typecheck` and `test`. Each part of
those two has its own script (`typecheck:backend`, `test:sdk`, `test:app`, ...), which is what each CI job calls. CI
(`.github/workflows/ci.yml`) runs on every PR: backend typecheck plus `bun test` against a real Postgres service container, the
SDK packages' typecheck and tests, and the app (`packages/frontend`, Bloom): `bloom check --platform web,android`, `bloom test` and
the production web build, against the Bloom commit `packages/frontend/bloom.pin` names and oxy's `main`, laid out beside
the checkout. The SDK jobs still typecheck and test the legacy `@allo/core` and `@allo/react` until they are deleted. `app-android.yml` compiles the
app's Android Kotlin; `engine.yml` tests the engine and AlloSDK's Bloom package. Running the backend suite locally needs a Postgres
server (the `*.realdb.test.ts` suites each create their own throwaway, fully-migrated database on it), `ALLO_KT_BIN` and
the engine's test build for the web (`build-wasm.sh --test-log`), which the backend job builds too: the `integration/`
suites drive the real backend with devices over the real engine (`integration/device.ts`, AlloSDK's `AlloChat` flows).
`packages/backend/README.md` has the commands.

Routes are checked by `bloom check`: the app's `Route` enum is written from `app/`, so a push to a route that does not exist does not
compile.
