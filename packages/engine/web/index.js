// The engine on the web (`@allo/engine`, for the bench and any script): the Bloom package's own loader
// (`bloom/bindings/AlloEngineWeb/engine-web.ts`), which Bloom apps reach through `MlsEngine`. Engines by handle, each
// call one JSON request and reply (`src/api.rs`); the engine itself loads on the first `engineCreate`, after
// `bun run build:wasm`.
export {
  engineCreate,
  engineFromState,
  engineHandle,
  engineExportWrapped,
  engineRestoreWrapped,
  engineHandleKeyed,
  useKeys,
  useVault,
  engineFree,
} from '../bloom/bindings/AlloEngineWeb/engine-web.ts';
export { memoryIsolatedKeys } from './memory-keys.ts';
