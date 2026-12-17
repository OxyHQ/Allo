/**
 * The Rust engine (`packages/engine`, OpenMLS) in bun: its web build (`engine/web/index.js` over the wasm-bindgen output),
 * one JSON request and reply per call (`packages/engine/src/api.rs`). Test-only: the suites need the test build
 * (`packages/engine/scripts/build-wasm.sh --test-log`), whose `ktUseLog` lets a device trust the test server's own Key
 * Transparency log. Nothing here does any cryptography; every key and every MLS operation is the engine's.
 */

/** `packages/engine/web/index.d.ts`. */
interface EngineWeb {
  engineCreate(): Promise<number>;
  engineHandle(handle: number, request: string): Promise<string>;
  engineExportWrapped(handle: number, key: string): Promise<string>;
  engineRestoreWrapped(handle: number, key: string, sealed: string): Promise<string>;
  useKeys(store: IsolatedKeys['store']): void;
  memoryIsolatedKeys(): IsolatedKeys;
  engineFree(handle: number): Promise<boolean>;
}

/** The devices' isolated keys (`IsolatedKey` in an app): non-extractable `CryptoKey`s in the process's memory. */
interface IsolatedKeys {
  create(name: string): Promise<void>;
  store: {
    sealWithIsolatedKey(
      name: string,
      plain: Uint8Array<ArrayBuffer>,
      context: string,
    ): Promise<Uint8Array<ArrayBuffer>>;
    openWithIsolatedKey(
      name: string,
      sealed: Uint8Array<ArrayBuffer>,
      context: string,
    ): Promise<Uint8Array<ArrayBuffer>>;
  };
}

let loaded: Promise<EngineWeb> | undefined;

/**
 * The devices' isolated keys: the engine's state at rest is an envelope whose data key is sealed under one, and no key is ever
 * taken with a request, as on the web.
 */
let keys: IsolatedKeys | undefined;

function web(): Promise<EngineWeb> {
  loaded ??= (import('../../../../engine/web/index.js') as Promise<EngineWeb>).then(
    (engine) => {
      keys = engine.memoryIsolatedKeys();
      engine.useKeys(keys.store);
      return engine;
    },
    (error: unknown) => {
      loaded = undefined;
      throw new Error(
        `the engine's web build did not load: run packages/engine/scripts/build-wasm.sh --test-log once (${String(error)})`,
      );
    },
  );
  return loaded;
}

/** An engine error (`{error: {code, message, accounts?, head?, wanted?}}`). */
export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly accounts: string[] = [],
    readonly head?: number,
    readonly wanted?: number,
  ) {
    super(`${code}: ${message}`);
  }
}

interface Reply {
  ok?: unknown;
  error?: { code: string; message: string; accounts?: string[]; head?: number; wanted?: number };
}

/** One engine, by handle. */
export class Engine {
  private constructor(private readonly handle: number) {}

  static async create(): Promise<Engine> {
    return new Engine(await (await web()).engineCreate());
  }

  async call<T = unknown>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
    const text = await (await web()).engineHandle(this.handle, JSON.stringify({ op, ...fields }));
    const reply = JSON.parse(text) as Reply;
    if (reply.error) {
      const e = reply.error;
      throw new EngineError(e.code, e.message, e.accounts ?? [], e.head, e.wanted);
    }
    return reply.ok as T;
  }

  /** The state at rest under the isolated key `key` (`makeStateKey`): the envelope. */
  async exportWrapped(key: string): Promise<string> {
    return Engine.ok<string>(await (await web()).engineExportWrapped(this.handle, key));
  }

  /** Makes this engine the one `exportWrapped` sealed under `key`. */
  async restoreWrapped(key: string, sealed: string): Promise<void> {
    await Engine.ok(await (await web()).engineRestoreWrapped(this.handle, key, sealed));
  }

  private static ok<T>(text: string): T {
    const reply = JSON.parse(text) as Reply;
    if (reply.error) throw new EngineError(reply.error.code, reply.error.message);
    return reply.ok as T;
  }

  /** A new isolated key `key`, a device's (`IsolatedKey.create()`). */
  static async makeStateKey(key: string): Promise<void> {
    await web();
    await keys?.create(key);
  }

  async free(): Promise<void> {
    await (await web()).engineFree(this.handle);
  }
}
