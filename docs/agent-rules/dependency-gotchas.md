# Dependency gotchas

**Keep `@oxy.so/core` on one version across the workspace.** The root `dependencies`, the backend and the SDK
(`packages/sdk`) pin the same exact `@oxy.so/core` and `@oxy.so/contracts`; the SDK also declares core as a peer
(`>=7.0.0 <8`) for the backends that use its `/server` entry. Move them together and inspect the installed resolution in
`bun.lock`, not only the manifests. `packages/sdk/README.md` records the SDK's release boundary.

**The app has no npm dependencies.** `packages/frontend` is Bloom: its dependencies are `bloom.json`'s (Bloom,
BloomUI, oxy's `OxyCore` and `OxyServices`, and AlloSDK by path), read from the Bloom and oxy checkouts beside this one, at the
commits `packages/frontend/pins/Bloom.pin` and `oxy.pin` name. AlloSDK reaches the engine through `packages/engine/bloom` by path; its wasm
(`packages/engine/scripts/build-wasm.sh`) and Android `.so` (`build-android.sh`) are built, not committed.

**`bun.lock` regeneration.** Always run `bun install` from the **monorepo root**,
never inside a package: a sub-package install can drop workspace resolution lines
from `bun.lock` and break CI. The root `packageManager` is the one bun pin:
every workflow's setup-bun reads it (`bun-version-file`, never a literal). The production image
(`packages/backend/Dockerfile`) keeps its own digest-pinned `FROM oven/bun:<version>`: moving it is a
deploy change (new digest, re-review), so `bun run check:bun-pin` warns, not fails, while it differs
from `packageManager`, and fails only when the Dockerfile declares no exact bun or more than one.
Regenerate the lockfile with the `packageManager` bun.
