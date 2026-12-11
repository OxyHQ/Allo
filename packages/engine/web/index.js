// The engine on the web, as Bloom's binding module `AlloEngineWeb` calls it
// (`bloom/bindings/AlloEngineWeb`): engines by handle, each call one JSON request and reply
// (`src/api.rs`). The `.wasm` is `pkg/` (`bun run build:wasm`), imported as a file asset: `bloom build
// web` (Bun's bundler) emits it beside the chunks and this resolves its URL from the chunk's; under Bun
// (the Bloom tests, the bench) the import is the file's path and its bytes are read from disk.
import init, { AlloEngine } from '../pkg/allo_engine.js';
import wasmAsset from '../pkg/allo_engine_bg.wasm' with { type: 'file' };

let ready;
const engines = new Map();
let next = 1;

function load() {
  if (!ready) {
    const url = wasmAsset.startsWith('/')
      ? new URL(`file://${wasmAsset}`)
      : new URL(wasmAsset, import.meta.url);
    ready =
      url.protocol === 'file:'
        ? import('node:fs/promises')
            .then((fs) => fs.readFile(url))
            .then((bytes) => init({ module_or_path: bytes }))
        : init({ module_or_path: url });
  }
  return ready;
}

function keep(engine) {
  const handle = next++;
  engines.set(handle, engine);
  return handle;
}

/** A new engine with no identity: its handle. */
export async function engineCreate() {
  await load();
  return keep(new AlloEngine());
}

/** An engine from a saved state (base64): its handle. */
export async function engineFromState(state) {
  await load();
  return keep(AlloEngine.fromState(state));
}

/** One JSON request to the engine `handle`, its JSON reply. */
export async function engineHandle(handle, request) {
  const engine = engines.get(handle);
  if (!engine) return JSON.stringify({ error: { code: 'invalid_state', message: 'no engine' } });
  return engine.handle(request);
}

/** Frees the engine `handle`. */
export async function engineFree(handle) {
  engines.get(handle)?.free();
  engines.delete(handle);
  return true;
}
