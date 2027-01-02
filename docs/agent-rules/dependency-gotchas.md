# Dependency gotchas

**Server and SDK.** The backend and `packages/sdk` pin the same exact `@oxy.so/core` and
`@oxy.so/contracts` for `/server`. The SDK declares Core as a peer (`>=7.0.0 <8`).
Inspect both workspace resolutions in `bun.lock` when either pin changes. See
`packages/sdk/README.md` for the boundary between the server, links and React entry points.

**App dependencies.** Keep the root and Expo app's Core pins aligned with the Oxy Services
peer range. Root Contracts must satisfy both Core and the hoisted Protocol. A workspace
override for Contracts would also change the server and SDK pins. Run `bun run test:app`
after a clean install to check the paths used by Metro and `bun run test:sdk` for the server entry.
React, Expo, NativeWind, Bloom and Oxy Services resolve from `bun.lock`. Build the Rust engine locally with `packages/engine/scripts/build-wasm.sh` for web or `build-android.sh` for Android. Never commit generated binaries.

**`bun.lock` regeneration.** Always run `bun install` from the **monorepo root**,
never inside a package: a sub-package install can drop workspace resolution lines
from `bun.lock` and break CI. The root `packageManager` is the one bun pin:
every workflow's setup-bun reads it (`bun-version-file`, never a literal). The production image
(`packages/backend/Dockerfile`) keeps its own digest-pinned `FROM oven/bun:<version>`: moving it is a
deploy change (new digest, re-review), so `bun run check:bun-pin` warns, not fails, while it differs
from `packageManager`, and fails only when the Dockerfile declares no exact bun or more than one.
Regenerate the lockfile with the `packageManager` bun.
