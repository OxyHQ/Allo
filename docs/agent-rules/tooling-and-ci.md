# Lint and CI

**Biome formats and lints the whole repository** (`biome.jsonc` at the root, single quotes, width 100). `bun run lint` is
`biome check .`; `bun run lint:fix` applies Biome's safe fixes and `bun run format` formats. A new guard goes in `biome.jsonc`. The
rules set to `"warn"` in `biome.jsonc` are a baseline of pre-existing violations to tighten, not a statement that they are fine. CI
runs `biome ci .` in the `lint` job. `.git-blame-ignore-revs` lists the mass-format commit
(`git config blame.ignoreRevsFile .git-blame-ignore-revs`).

CI (`.github/workflows/ci.yml`) runs on every PR: backend typecheck plus `bun test` against a real Postgres service container, the
SDK packages' typecheck and tests, and the app (`packages/frontend`, Bloom): `bloom check --platform web,android`, `bloom test` and
the production web build, against Bloom's `main` and oxy's `bloom` laid out beside the checkout. `app-android.yml` compiles the
app's Android Kotlin; `engine.yml` tests the engine and AlloSDK's Bloom package. Running the backend suite locally needs a Postgres
server and nothing else: the `*.realdb.test.ts` suites each create their own throwaway, fully-migrated database on it.
`packages/backend/README.md` has the commands.

Routes are checked by `bloom check`: the app's `Route` enum is written from `app/`, so a push to a route that does not exist does not
compile.
