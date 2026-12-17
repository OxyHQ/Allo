// The engine on the web and in the tests (the binding module `AlloEngineWeb`, `@worker extern module "./engine-web"`): engines by handle,
// each call one JSON request and reply (`packages/engine/src/api.rs`).
//
// It runs in a worker of its own (Bloom's `@worker`), never on the page's thread: the engine's memory (the device's keys, every group's
// secrets) is only the worker's. At rest the state is an envelope (`engineExportWrapped`, version 2): the engine seals it under a
// fresh 32-byte data key made here for that one export, and the data key is sealed under the device's `IsolatedKey` (Bloom's
// non-extractable AES-GCM `CryptoKey` in IndexedDB, `@oxy.so/bloom-language/dom/isolated-key`). The data key exists only in this
// worker, for one call; no key the page could read ever seals the state. The worker refuses a request from the page that names a
// storage key (`exportSealed`, `restoreSealed`), so the page cannot have the state sealed under a key it knows.
//
// A state saved before the envelope (sealed under a raw storage key in the account's `SecretVault`) is opened once, by
// `engineHandleKeyed` (`restoreSealed` only, the key read here from the vault), and saved again as an envelope (AlloChat's
// migration, which then deletes the raw key).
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

/** The two calls of Bloom's isolated keys (`IsolatedKey`'s) the envelope uses: they throw `IsolatedKeyError`'s cases by name. */
type Keys = Pick<
  typeof import('@oxy.so/bloom-language/dom/isolated-key'),
  'sealWithIsolatedKey' | 'openWithIsolatedKey'
>;

let givenKeys: Keys | undefined;

/** Bloom's isolated keys, the worker's (IndexedDB): imported at the first envelope, as the vault is. */
function keys(): Promise<Keys> {
  return givenKeys ? Promise.resolve(givenKeys) : import('@oxy.so/bloom-language/dom/isolated-key');
}

/** A tool's own isolated keys in place of Bloom's (the bench and the backend's harness, outside a Bloom build), as `useVault`. */
export function useKeys(store: Keys): void {
  if (
    typeof store?.sealWithIsolatedKey !== 'function' ||
    typeof store?.openWithIsolatedKey !== 'function'
  )
    return;
  givenKeys = store;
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

function bytesOf(base64: string): Uint8Array<ArrayBuffer> {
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

/** The requests that take a storage key: never from the page (the envelope's calls make theirs here). */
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
      'the state is sealed in the worker: use engineExportWrapped and engineRestoreWrapped',
    );
  }
  return engine.handle(request);
}

/** Standard base64 of `bytes`. */
function base64Of(bytes: ArrayLike<number>): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0);
  return btoa(binary);
}

/** The envelope's version byte, and the context its data key is sealed for. */
const ENVELOPE = 2;
const DATA_KEY_CONTEXT = 'allo.engine.state';

/**
 * The engine `handle`'s state at rest, sealed under the isolated key `key` (the device's; made by the app with `IsolatedKey.create()`):
 * `{ok: envelope}`, the envelope standard base64 of `[2, n, the data key sealed under key (n bytes), the state the engine sealed under
 * the data key]`. Throws `'absent'` when there is no such key (`IsolatedKeyError`, typed across the worker).
 */
export async function engineExportWrapped(handle: number, key: string): Promise<string> {
  const engine = engines.get(handle);
  if (!engine) return refusal('invalid_state', 'no engine');
  const store = await keys();
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  try {
    const reply = JSON.parse(
      engine.handle(JSON.stringify({ op: 'exportSealed', storageKey: base64Of(dataKey) })),
    ) as { ok?: string; error?: unknown };
    if (reply.error !== undefined || typeof reply.ok !== 'string') return JSON.stringify(reply);
    const wrapped = await store.sealWithIsolatedKey(key, dataKey, DATA_KEY_CONTEXT);
    const state = bytesOf(reply.ok);
    const envelope = new Uint8Array(2 + wrapped.length + state.length);
    envelope[0] = ENVELOPE;
    envelope[1] = wrapped.length;
    envelope.set(wrapped, 2);
    envelope.set(state, 2 + wrapped.length);
    return JSON.stringify({ ok: base64Of(envelope) });
  } finally {
    dataKey.fill(0);
  }
}

/**
 * Makes the engine `handle` the one `engineExportWrapped` sealed under the isolated key `key`: the engine's reply (`decrypt` when
 * the state does not open, `invalid_request` for what is no envelope). Throws `'wrongKey'` when the data key does not open under
 * `key`, `'absent'` when there is no such key.
 */
export async function engineRestoreWrapped(
  handle: number,
  key: string,
  sealed: string,
): Promise<string> {
  const engine = engines.get(handle);
  if (!engine) return refusal('invalid_state', 'no engine');
  let envelope: Uint8Array;
  try {
    envelope = bytesOf(sealed);
  } catch {
    return refusal('invalid_request', 'the sealed state is not base64');
  }
  const size = envelope[1] ?? 0;
  if (envelope[0] !== ENVELOPE || envelope.length < 2 + size)
    return refusal('invalid_request', 'not an envelope of the state (version 2)');
  const store = await keys();
  const dataKey = await store.openWithIsolatedKey(
    key,
    envelope.slice(2, 2 + size),
    DATA_KEY_CONTEXT,
  );
  try {
    return engine.handle(
      JSON.stringify({
        op: 'restoreSealed',
        storageKey: base64Of(dataKey),
        sealed: base64Of(envelope.subarray(2 + size)),
      }),
    );
  } finally {
    dataKey.fill(0);
  }
}

/**
 * A state saved before the envelope, opened once: `restoreSealed` with the raw storage key read here from the vault `vaultName` at
 * `key`, never from the page. Nothing is sealed under that key any more. The vault's failure is the reply's error: `no_storage_key`
 * when there is none, `vault_<code>` when the vault does not open (`SecretVault`'s codes: 2 unavailable, 3 unreadable, 4 failed).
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
  if (body.op !== 'restoreSealed')
    return refusal(
      'invalid_request',
      `${String(body.op)}: only a saved state is opened with the vault's key`,
    );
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

/** Frees the engine `handle`. */
export async function engineFree(handle: number): Promise<boolean> {
  engines.get(handle)?.free();
  engines.delete(handle);
  return true;
}
