# The app: architecture and theming

The app is `packages/frontend`, 100% Bloom (no React Native, Expo or JavaScript of its own), with the shape of Gemies' Bloom app
(Bloom ADR 0012): `bloom.json`, `app/` (one file per route), `components/`, `lib/`, `state/` (each folder a module, its tests
`*.test.bloom` beside it), `assets/`, `locales/` and `public/`. The plan and its phases: [`docs/allo-bloom-app.md`](../allo-bloom-app.md).
The Expo app it replaced was never launched and is in git history only.

- **A thin host over AlloSDK.** The chats, the conversation, the channels, the channel form and the devices list (Settings → Devices; never a device notice in the chats)
  are AlloSDK's screens (`packages/sdk/bloom`), the same ones Mention shows. The app hands them its navigation (callbacks), its
  session (`AlloChatHost`, `AlloPeople`, `AlloChannelsHost`) and its theme. A screen never lives twice: what another host could use
  goes in the SDK, with an option for what differs (`root`, `leading`), never an app-specific branch.
- The [shared chat components](../allo-bloom-app.md#dónde-se-construye-cada-pantalla) own presentation for both Allo and
  Studio. Keep transport, navigation callbacks, capability checks and directory data at the host boundary. Only pass actions
  supported by that host. Test the narrow reader, wide list and conversation, and the standalone conversation in an SDK consumer.
- **Bloom's pieces only.** Every screen uses Bloom's `TopToolbar`, `Button`, surfaces and lists; the shell is Bloom's `AiChatShell`
  with BloomUI's `Sidebar` (docked from 768, the reveal drawer below) and the `NavigationStack`'s tabs; the settings are BloomUI's
  `SettingsDialog` (a dialog on the web, the stack's screens on Android). A missing piece is fixed in Bloom (`scripts/ship.sh` on
  Bloom's `main`), never hand-built here.
- **Layout and theme.** Pure flow layout (stacks, their spacing, padding and frames); the theme is set once at the root
  (`.colorPreset`, the account's colour or the shared monochrome preset) and everything inherits it; no literal colours, no shadows; a screen that
  reads data draws Bloom's skeleton, never a spinner.
- **Where the API is** comes from the build (`bloom.json`'s `config`, Bloom ADR 0012): `BuildConfig.alloApi` is
  `https://api.allo.you` in a release build and the backend on this machine (`bun run dev:backend`, port 4140; a phone over
  `adb reverse tcp:4140 tcp:4140`) in a debug one, so `bloom dev` never registers a device on a real account. The app hands it to
  AlloSDK's hosts; never write an API URL as a literal.
- **Strings** are in `locales/` (en, es, it), the SDK's in its own `locales/` (15 languages).
- **Checks**: `bloom check` and `bloom test` in `packages/frontend` (and in `packages/sdk/bloom` for an SDK change), `bloom build
  android --check-only` for the Android Kotlin (CI: `app-android.yml`; locally under `.android-build/android-check.lock`), and
  `deploy/web/build.sh` for the production web build (it needs the engine's wasm, `packages/engine/scripts/build-wasm.sh`).
