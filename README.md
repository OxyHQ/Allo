# Allo

<p align="center">
  <b>A cross platform chat app with end to end encrypted direct messages.</b><br>
  One Expo app using Bloom for web and Android, an Express backend on PostgreSQL, and identity from Oxy.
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
> The app reaches the Rust engine through `AlloChat` in [the frontend](packages/frontend/lib/chat).
> On the web the keys are sealed under a non-extractable WebCrypto key in IndexedDB: a script running in the page's
> origin can use them while it runs, though it cannot export them. [`docs/encryption.mdx`](docs/encryption.mdx) and
> the [threat model](docs/platform/threat-model.md) describe the platform's protections and limits.

## Packages

The repo is a Bun workspace monorepo. Everything lives under `packages/`.

| Package | What it is |
|---|---|
| [`packages/frontend`](packages/frontend/) | Expo Router, Bloom and NativeWind for allo.you and Android |
| [`packages/sdk`](packages/sdk/) | `@oxy.so/allo-sdk` for managed-team snapshot reads by backends |
| [`packages/engine`](packages/engine/) | The end-to-end engine (Rust, OpenMLS), for Android, iOS and the web (wasm), and `allo-kt`, the Key Transparency directory (`kt/`) |
| [`@allo/backend`](packages/backend/) | Express API and Socket.IO server — PostgreSQL via drizzle, for every domain |
| [`@allo/shared-types`](packages/shared-types/) | The `/v1` wire contract: zod schemas and types |

Identity and sessions come from Oxy Services. The backend uses `@oxy.so/core/server` for authentication, CORS and rate limits.

There is no `controllers/` directory in the backend: routes hold their own handlers and call `services/`, the
Socket.IO server is `src/runtime/socket.ts`, and `server.ts` only boots.

## Quick start

You need Node 20.19+, Bun and a PostgreSQL instance. The root `engines` field pins Node
`>=20.19.0` and Bun `>=1.0.0`.

```bash
bun install            # postinstall builds the contracts, the SDK and @allo/shared-types
bun run dev:backend    # bun --watch with hot reload
```

See [the frontend README](packages/frontend/README.md) for native setup and the browser test.

```bash
packages/engine/scripts/build-wasm.sh
bun run typecheck:app && bun run test:app
bun run dev:frontend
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
| `bun run typecheck` | Check backend, SDK packages and Expo app |
| `bun run test` | Test backend on both drivers, SDK packages and Expo app |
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
> `lint` job. The app also runs TypeScript and a Chromium smoke test.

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
| [The app](packages/frontend/README.md) | App setup, links, tests and deployment |
| [SDK](docs/platform/sdk.md) | Backend entry point and cross-app links |

Per package detail lives in [`packages/backend/README.md`](packages/backend/README.md) and
[`packages/sdk/README.md`](packages/sdk/README.md).

## Contributing

Issues and pull requests are welcome. Fork, branch, make the change, run
`bun run check`, then open a pull request.

## License

[MIT](LICENSE). Copyright (c) 2024-present OxyHQ.
