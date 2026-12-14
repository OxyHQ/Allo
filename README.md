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

<table>
<tr>
<td valign="top" width="50%">

### 🔐 Encrypted where it counts

Direct messages are encrypted on the device before they leave it. The server stores
ciphertext and public keys, never private key material.

Private keys live in the iOS Keychain and the Android Keystore through
`expo-secure-store`. Only the public half of a device bundle ever reaches the backend.

</td>
<td valign="top" width="50%">

### 📱 Device first

Messages are written locally first and the server is secondary.

Mutations made offline are queued and replayed on reconnect, so the app keeps working
without a network.

</td>
</tr>
</table>

> [!NOTE]
> Every conversation is an MLS group. The app encrypts, decrypts and stores messages on
> the device through the Allo platform SDK (`packages/core`, consumed by the app via
> `packages/react`); the server carries ciphertext and public keys. Each installation is
> a *device* with its own signing key, approved by one that is already signed in.
> [`docs/platform/`](docs/platform/) describes the design and its threat model, including
> what the web build cannot protect: its keys live in IndexedDB, readable by any script on
> the origin.

## Packages

The repo is a Bun workspace monorepo. Everything lives under `packages/`.

| Package | What it is |
|---|---|
| [`packages/frontend`](packages/frontend/) | The app for the web (allo.you) and Android, 100% Bloom: a thin host over AlloSDK's screens ([`docs/allo-bloom-app.md`](docs/allo-bloom-app.md)) |
| [`packages/sdk`](packages/sdk/) | `@oxy.so/allo-sdk` for other apps, and AlloSDK's Bloom screens (`bloom/`) every Oxy app shows |
| [`packages/engine`](packages/engine/) | The end-to-end engine (Rust, OpenMLS), for Android, iOS and the web (wasm) |
| [`@allo/backend`](packages/backend/) | Express API and Socket.IO server — PostgreSQL via drizzle, for every domain |
| [`@allo/shared-types`](packages/shared-types/) | TypeScript types shared by both |

Identity and sessions come from the Oxy platform rather than from a login system in this
repo: oxy's Bloom packages (`OxyCore`, `OxyServices`) in the app,
`@oxy.so/core/server` for the backend's auth, CORS and rate limit middleware, and
Bloom for the app's UI.

There is no `controllers/`, `middleware/` or `sockets/` directory in the backend. Routes
hold their own handlers and the Socket.IO wiring sits directly in `server.ts`.

## Quick start

You need Node 20.19+, Bun and a PostgreSQL instance. The root `engines` field pins Node
`>=20.19.0` and Bun `>=1.0.0`.

```bash
bun install            # postinstall builds @allo/shared-types for you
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

The chat transport was replaced, not extended. The decision and the design are in
[`docs/adr/0001-clean-break-platform.md`](docs/adr/0001-clean-break-platform.md) and
[`docs/platform/`](docs/platform/). The app reaches it through AlloSDK's `AlloChat` (each installation a device of the
person's chats, ADR 0003) over the Rust engine, whose keys stay in the engine.

## Documentation

Describing the system as it runs today:

| Doc | Subject |
|---|---|
| [Overview](docs/index.mdx) | What Allo is and how the pieces fit together |
| [Architecture](docs/architecture.mdx) | Packages, data flow, and the realtime transport |
| [Encryption](docs/encryption.mdx) | Device keys, static ECDH derivation, and what is not implemented |
| [API reference](docs/api.mdx) | The REST and Socket.IO surface |

Per package detail lives in [`packages/backend/README.md`](packages/backend/README.md) and
[`packages/sdk/README.md`](packages/sdk/README.md).

## Contributing

Issues and pull requests are welcome. Fork, branch, make the change, run
`bun run check`, then open a pull request.

## License

[MIT](LICENSE). Copyright (c) 2024-present OxyHQ.

For the supervised messaging UI, the existing local harness also accepts
`?harnessSupervised=1` on the initial URL. It uses the real Allo client and MLS
engine with the in-memory transport and minimal people fixtures. In that browser,
`window.dispatchEvent(new CustomEvent('allo:harness-policy', { detail: 'blocked' }))`
withholds the conversation; `unavailable` simulates authority failure and `allowed`
restores it. These controls exist only behind `ALLO_HARNESS=1`; they are visual
fixtures, not authorization proofs. The backend's supervised messaging tests run
against PostgreSQL and the real Oxy SDK transport to a bounded authority fixture.
