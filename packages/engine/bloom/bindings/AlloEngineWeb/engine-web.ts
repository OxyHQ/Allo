// The engine on the web and in the tests (the binding module `AlloEngineWeb`, `extern module "./engine-web"`): engines by handle, each call
// one JSON request and reply (`packages/engine/src/api.rs`).
//
// The engine itself (OpenMLS, about 1.8 MB of wasm) is never part of the page that imports this: its wasm-bindgen glue and its
// bytes are two modules `scripts/build-wasm.sh` writes beside this file (`web/allo_engine.js`, `web/allo_engine_wasm.js`, the
// bytes as base64; not committed), imported only when the first engine is made, so a web app's bundler splits them into a chunk
// of their own that loads when the chats open or a message is sent, never with the app's first page. The bytes travel inside a
// script module rather than as a `.wasm` file so every Bloom web build, `bloom dev web` and `bloom test` load them alike, with
// no asset step. Compiling them needs `'wasm-unsafe-eval'` in a page's `script-src`, never `'unsafe-eval'`.

type Engine = { handle(request: string): string; free(): void };
type Glue = {
  default: (options: { module_or_path: BufferSource }) => Promise<unknown>;
  AlloEngine: { new (): Engine; fromState(state: string): Engine };
};

let ready: Promise<Glue> | undefined;
let told = false;
const engines = new Map<number, Engine>();
let next = 1;

// The two modules are a build output, so a checkout that never ran `scripts/build-wasm.sh` has none: every engine fails to
// open, and a caller that turns that into "unavailable" (AlloSDK's chat) leaves its tests failing with no word of why. The
// failure names the missing build, and says so once on the console, where a test run shows it.
function missingBuild(error: unknown): Error {
  const failure = new Error(
    `AlloEngine's web build did not load (bindings/AlloEngineWeb/web/, written by packages/engine/scripts/build-wasm.sh; run it once in a new checkout and again after the engine changes): ${error}`,
    { cause: error },
  );
  if (!told) {
    told = true;
    console.error(failure.message);
  }
  return failure;
}

function bytesOf(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function load(): Promise<Glue> {
  ready ??= Promise.all([import('./web/allo_engine.js'), import('./web/allo_engine_wasm.js')]).then(
    async ([glue, wasm]) => {
      await (glue as Glue).default({
        module_or_path: bytesOf((wasm as { default: string }).default),
      });
      return glue as Glue;
    },
    (error) => {
      ready = undefined;
      throw missingBuild(error);
    },
  );
  return ready;
}

function keep(engine: Engine): number {
  const handle = next++;
  engines.set(handle, engine);
  return handle;
}

/** A new engine with no identity: its handle. */
export async function engineCreate(): Promise<number> {
  const glue = await load();
  return keep(new glue.AlloEngine());
}

/** An engine from a saved state (base64): its handle. */
export async function engineFromState(state: string): Promise<number> {
  const glue = await load();
  return keep(glue.AlloEngine.fromState(state));
}

/** One JSON request to the engine `handle`, its JSON reply. */
export async function engineHandle(handle: number, request: string): Promise<string> {
  const engine = engines.get(handle);
  if (!engine) return JSON.stringify({ error: { code: 'invalid_state', message: 'no engine' } });
  return engine.handle(request);
}

/** Frees the engine `handle`. */
export async function engineFree(handle: number): Promise<boolean> {
  engines.get(handle)?.free();
  engines.delete(handle);
  return true;
}
