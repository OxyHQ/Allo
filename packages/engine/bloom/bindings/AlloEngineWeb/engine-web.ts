// The engine on the web and in the tests (the binding module `AlloEngineWeb`, `@worker extern module "./engine-web"`): engines by handle,
// each call one JSON request and reply (`packages/engine/src/api.rs`).
//
// It runs in a worker of its own (Bloom's `@worker`), never on the page's thread: the engine's memory (the device's keys, every group's
// secrets) is only the worker's. The state's storage key never crosses either: the worker reads it from the account's `SecretVault`
// (`engineHandleKeyed`, the same IndexedDB the app's vault is, under its non-extractable wrapping key) and hands it to the engine
// itself, and it refuses a request from the page that names one (`exportSealed`, `restoreSealed` come only keyed), so the page cannot
// have the state sealed under a key it knows.
//
// The engine itself (OpenMLS, about 1.8 MB of wasm) is never part of the page: its wasm-bindgen glue and its bytes are two modules
// `scripts/build-wasm.sh` writes beside this file (`web/allo_engine.js`, `web/allo_engine_wasm.js`, the bytes as base64; not
// committed), bundled with this file into the worker's own script (`worker-<hash>.js`), which the page loads only at its first call
// to the engine, when the chats open or a message is sent, never with the app's first page. The bytes travel inside a script
// module rather than as a `.wasm` file so every Bloom web build, `bloom dev web` and `bloom test` load them alike, with no asset
// step. Compiling them needs `'wasm-unsafe-eval'` in the `script-src` of the worker's script, never `'unsafe-eval'`.

type Engine = { handle(request: string): string; free(): void };
/** The two calls of Bloom's vault store (`SecretVault`'s) the keyed requests use. */
type Vault = Pick<
  typeof import('@oxy.so/bloom-language/dom/secret-vault'),
  'secretVaultGet' | 'secretVaultPut'
>;

let given: Vault | undefined;

/** Bloom's vault store, the worker's (`SecretVault`'s IndexedDB): imported at the first keyed call, so a tool that loads this file
 * outside a Bloom build and never seals the state needs none; one that does hands its own (`useVault`). */
function vault(): Promise<Vault> {
  return given ? Promise.resolve(given) : import('@oxy.so/bloom-language/dom/secret-vault');
}

/**
 * A tool's own vault store in place of Bloom's (the wasm bench, outside a Bloom build). The page cannot hand one through the worker:
 * functions do not cross a structured clone, and anything else is ignored.
 */
export function useVault(store: Vault): void {
  if (typeof store?.secretVaultGet !== 'function' || typeof store?.secretVaultPut !== 'function')
    return;
  given = store;
}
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

/** The engine's reply with an error. */
function refusal(code: string, message: string): string {
  return JSON.stringify({ error: { code, message } });
}

/** The requests that take a storage key: only `engineHandleKeyed` sends them, with the vault's. */
const KEYED = new Set(['exportSealed', 'restoreSealed']);

/** The op a request names, none when it is not a JSON object. */
function opOf(request: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(request);
    return typeof parsed === 'object' && parsed !== null
      ? String((parsed as { op?: unknown }).op ?? '')
      : undefined;
  } catch {
    return undefined;
  }
}

/** One JSON request to the engine `handle`, its JSON reply. A request that would take a storage key from the page is refused. */
export async function engineHandle(handle: number, request: string): Promise<string> {
  const engine = engines.get(handle);
  if (!engine) return refusal('invalid_state', 'no engine');
  if (KEYED.has(opOf(request) ?? '')) {
    return refusal(
      'invalid_request',
      'the storage key comes from the vault: send it with engineHandleKeyed',
    );
  }
  return engine.handle(request);
}

/** Standard base64 of `bytes`. */
function base64Of(bytes: readonly number[]): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * One request to the engine `handle` that takes the state's storage key (`exportSealed`, `restoreSealed`), with the key read here from
 * the vault `vaultName` at `key`, never from the page. The vault's failure is the reply's error: `no_storage_key` when there is none,
 * `vault_<code>` when the vault does not open (`SecretVault`'s codes: 2 unavailable, 3 unreadable, 4 failed).
 */
export async function engineHandleKeyed(
  handle: number,
  request: string,
  vaultName: string,
  key: string,
): Promise<string> {
  const engine = engines.get(handle);
  if (!engine) return refusal('invalid_state', 'no engine');
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(request) as Record<string, unknown>;
  } catch {
    return refusal('invalid_request', 'not a JSON request');
  }
  if (!KEYED.has(String(body.op ?? '')))
    return refusal('invalid_request', `${String(body.op)} takes no storage key`);
  const answer = await (await vault()).secretVaultGet(vaultName, key);
  const code = answer[0] ?? 4;
  if (code === 1) return refusal('no_storage_key', `no ${key} in the vault`);
  if (code !== 0) return refusal(`vault_${code}`, `the vault did not open ${key}`);
  const bytes = answer.slice(1);
  try {
    return engine.handle(JSON.stringify({ ...body, storageKey: base64Of(bytes) }));
  } finally {
    bytes.fill(0);
  }
}

/** Whether the vault `vaultName` holds the storage key `key`: `SecretVault`'s code (0 there, 1 absent, 2 unavailable, 3 unreadable, 4 failed). */
export async function storageKeyState(vaultName: string, key: string): Promise<number> {
  const answer = await (await vault()).secretVaultGet(vaultName, key);
  answer.fill(0, 1);
  return answer[0] ?? 4;
}

/** A new storage key (32 random bytes) kept in the vault `vaultName` at `key`: `SecretVault`'s code (0 kept). */
export async function makeStorageKey(vaultName: string, key: string): Promise<number> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  try {
    return await (await vault()).secretVaultPut(vaultName, key, [...bytes], 'thisDeviceOnly');
  } finally {
    bytes.fill(0);
  }
}

/** Frees the engine `handle`. */
export async function engineFree(handle: number): Promise<boolean> {
  engines.get(handle)?.free();
  engines.delete(handle);
  return true;
}
