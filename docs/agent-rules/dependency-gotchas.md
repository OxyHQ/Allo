# Dependency gotchas

**Keep the server and SDK on the same version of `@oxy.so/core`.** The root `dependencies`, the backend and the SDK
(`packages/sdk`) pin the same exact `@oxy.so/core` and `@oxy.so/contracts`; the SDK also declares core as a peer
(`>=7.0.0 <8`) for the backends that use its `/server` entry. Move them together and inspect the installed resolution in
`bun.lock`, not only the manifests. `packages/sdk/README.md` records the SDK's release boundary.

**App dependencies.** The Expo app and Oxy Services share a Core instance that satisfies Services' peer range.
Keep the app's Core pin in `packages/frontend/package.json`. A workspace override would also change what the server
and SDK resolve. Services, Core and Protocol must also resolve the same compatible Contracts package in Metro.
Run `bun run test:app` after a clean install to check these paths, including the hoisted Protocol dependency.
React, Expo, NativeWind, Bloom and Oxy Services resolve from `bun.lock`. Build the Rust engine locally with `packages/engine/scripts/build-wasm.sh` for web or `build-android.sh` for Android. Never commit generated binaries.

**`bun.lock` regeneration.** Always run `bun install` from the **monorepo root**,
never inside a package: a sub-package install can drop workspace resolution lines
from `bun.lock` and break CI. The root `packageManager` is the one bun pin:
every workflow's setup-bun reads it (`bun-version-file`, never a literal). The production image
(`packages/backend/Dockerfile`) keeps its own digest-pinned `FROM oven/bun:<version>`: moving it is a
deploy change (new digest, re-review), so `bun run check:bun-pin` warns, not fails, while it differs
from `packageManager`, and fails only when the Dockerfile declares no exact bun or more than one.
Regenerate the lockfile with the `packageManager` bun.
