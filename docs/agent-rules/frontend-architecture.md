# Frontend architecture

Use the [Expo app](../../packages/frontend/README.md) as the single web and Android client.
Route entries live in `app/`, screens in `components/` and shared logic in `lib/`. Use
Bloom's React components, NativeWind, root theme and Oxy Services session. Keep app
translations together in `locales/`. Resolve API origins through `config.ts`.

The `lib/chat` host uses the existing Rust client through the web worker and
Android module. Keep session lifetimes isolated by account. Preserve the deployed
storage identifiers, versioned envelope and history shape. Run the documented
integration tests on temporary accounts and databases whenever the host changes.
