# Allo

<p align="center">
  <b>A cross platform chat app with end to end encrypted direct messages.</b><br>
  One Bloom app for the web and Android, an Express backend on PostgreSQL, and identity from Oxy.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-440151?style=flat-square"></a>
  <img alt="Bun" src="https://img.shields.io/badge/bun-1.0+-440151?style=flat-square&logo=bun&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-440151?style=flat-square&logo=typescript&logoColor=white">
</p>

---

Chats are end to end encrypted on the device before they leave it. Every chat is an MLS group of the people's devices,
run by a Rust engine on OpenMLS (`packages/engine`) that holds every key. Each app installation registers itself as a
device of the person's chats when they sign in with Oxy (no approval step, no PIN, no recovery phrase), and every
account's devices are published in a Key Transparency log that each device checks before it encrypts to anyone. The
server stores ciphertext and public keys, never a key that opens a message. Photos, videos and files are sealed on the
device and stored as private, encrypted Oxy files.

> [!NOTE]
> The app reaches the engine only through AlloSDK's `AlloChat` (`packages/sdk/bloom`), the same code Mention runs.
> On the web the keys are sealed under a non-extractable WebCrypto key in IndexedDB: a script running in the page's
> origin can use them while it runs, though it cannot export them. [`docs/encryption.mdx`](docs/encryption.mdx) and
> the [threat model](docs/platform/threat-model.md) say what is defended and what is not built yet (history on a new
> device, backups, group chats).

## Packages

The repo is a Bun workspace monorepo. Everything lives under `packages/`.

| Package | What it is |
|---|---|
| [`packages/frontend`](packages/frontend/) | The app for the web (allo.you) and Android, 100% Bloom: a thin host over AlloSDK's screens ([`docs/allo-bloom-app.md`](docs/allo-bloom-app.md)) |
| [`packages/sdk`](packages/sdk/) | `@oxy.so/allo-sdk` for other apps, and AlloSDK's Bloom screens (`bloom/`) every Oxy app shows |
| [`packages/engine`](packages/engine/) | The end-to-end engine (Rust, OpenMLS), for Android, iOS and the web (wasm), and `allo-kt`, the Key Transparency directory (`kt/`) |
| [`@allo/backend`](packages/backend/) | Express API and Socket.IO server — PostgreSQL via drizzle, for every domain |
| [`@allo/shared-types`](packages/shared-types/) | The `/v1` wire contract: zod schemas and types |
| `packages/core`, `packages/react`, `spikes/mls` | Legacy: the retired app's TypeScript SDK and its spike. No app uses them; they are being deleted |

Identity and sessions come from the Oxy platform rather than from a login system in this
repo: oxy's Bloom packages (`OxyCore`, `OxyServices`) in the app,
`@oxy.so/core/server` for the backend's auth, CORS and rate limit middleware, and
Bloom for the app's UI.

There is no `controllers/` directory in the backend: routes hold their own handlers and call `services/`, the
Socket.IO server is `src/runtime/socket.ts`, and `server.ts` only boots.

## Quick start

You need Node 20.19+, Bun and a PostgreSQL instance. The root `engines` field pins Node
`>=20.19.0` and Bun `>=1.0.0`.

```bash
bun install            # postinstall builds the contracts, the SDK and @allo/shared-types (and the legacy core, react)
bun run dev:backend    # bun --watch with hot reload
```

The app is Bloom (the `bloom` compiler, built from OxyHQ/Bloom beside this checkout, with OxyHQ/oxy beside it too):

```bash
packages/engine/scripts/build-wasm.sh                   # the engine for the web, once
cd packages/frontend && bloom dev web --port 8140       # the web app
bloom check && bloom test                               # its checks
```

Before opening a pull request, run what CI runs:

```bash
bun run check
```

<details>
<summary><b>Every script, by package</b></summary>

<br>

**Root**

| Script | What it does |
|---|---|
| `bun run dev` | Start every package in dev mode |
| `bun run dev:backend` | Start the backend |
| `bun run build` | Build every package |
| `bun run build:shared-types` / `build:backend` | Build one of them |
| `bun run lint` | Read-only style and lint checks (Biome) |
| `bun run format` | Writes formatting (Biome) |
| `bun run typecheck` | Type checks: the backend, the SDK packages and the app (`bloom check`) |
| `bun run test` | Tests: the backend (on both drivers), the SDK packages and the app (`bloom test`) |
| `bun run check` | What CI runs: lint, the repo's validators, typecheck and test, never modifying files |
| `bun run start:backend` | Production start |
| `bun run clean` | Remove build artifacts and `node_modules` |

**`@allo/backend`**: `dev`, `start`, `build`, `test` (`bun test`, which needs a real Postgres
server — each `*.realdb.test.ts` suite creates its own throwaway, fully-migrated
database on it), `clean`, plus `db:generate` and `db:migrate`.

**`@allo/shared-types`**: `build`, `dev` (watch), `typecheck`, `test`, `clean`.

**Postgres migrations ARE applied by the deploy, in two phases.** `packages/backend/drizzle/`
holds them and `bun run db:migrate -- --target-database=<name> --phase=<pre|post|all>` is the
only migrator. `deploy-aws.yml` sets `RUN_MIGRATIONS: "true"` and runs `--phase=pre` before
the rollout and `--phase=post` after it, each as a one-shot ECS task — so merging a schema
change ships it, and the `-- oxy:deploy-phase=` marker on each `.sql` decides which side of
the rollout it lands on.

</details>

> [!NOTE]
> Formatting and linting are Biome (`biome.jsonc`): `bun run lint` runs `biome check .`,
> `bun run lint:fix` applies safe fixes and `bun run format` formats. CI runs `bun run lint` in its
> `lint` job. The app is checked by `bloom check`.

## The Allo platform

The chat transport was replaced, not extended ([ADR 0001](docs/adr/0001-clean-break-platform.md)), and then rebuilt on
the Rust engine with a device per app installation and Key Transparency
([ADR 0003](docs/adr/0003-e2e-every-app-key-transparency.md)). Channels are
[ADR 0004](docs/adr/0004-channels.md); encrypted attachments [ADR 0005](docs/adr/0005-encrypted-attachments.md). The
binding rules for agents are [`docs/agent-rules/the-allo-platform.md`](docs/agent-rules/the-allo-platform.md).

## Documentation

Describing the system as it runs today:

| Doc | Subject |
|---|---|
| [Overview](docs/index.mdx) | What Allo is and how the pieces fit together |
| [Architecture](docs/architecture.mdx) | Packages, the device, the backend, realtime and deploy |
| [Encryption](docs/encryption.mdx) | The engine, devices, Key Transparency, and what is not built |
| [Threat model](docs/platform/threat-model.md) | What the server sees, who is defended against, and what is not |
| [The app](docs/allo-bloom-app.md) | The Bloom app's routes, phases and deploy (in Spanish) |

Per package detail lives in [`packages/backend/README.md`](packages/backend/README.md) and
[`packages/sdk/README.md`](packages/sdk/README.md).

## Contributing

Issues and pull requests are welcome. Fork, branch, make the change, run
`bun run check`, then open a pull request.

## License

[MIT](LICENSE). Copyright (c) 2024-present OxyHQ.
