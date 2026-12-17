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
  engineHandleKeyed(handle: number, request: string, vault: string, key: string): Promise<string>;
  makeStorageKey(vault: string, key: string): Promise<number>;
  useVault(store: {
    secretVaultGet(vault: string, key: string): Promise<number[]>;
    secretVaultPut(
      vault: string,
      key: string,
      bytes: readonly number[],
      policy: string,
    ): Promise<number>;
  }): void;
  engineFree(handle: number): Promise<boolean>;
}

let loaded: Promise<EngineWeb> | undefined;

/**
 * The devices' vault (`SecretVault` in an app): memory, for the process. The engine reads a device's storage key from it
 * and never takes one with a request, as on the web.
 */
const vaults = new Map<string, number[]>();

function web(): Promise<EngineWeb> {
  loaded ??= (import('../../../../engine/web/index.js') as Promise<EngineWeb>).then(
    (engine) => {
      engine.useVault({
        secretVaultGet: async (vault, key) => {
          const bytes = vaults.get(`${vault}/${key}`);
          return bytes ? [0, ...bytes] : [1];
        },
        secretVaultPut: async (vault, key, bytes) => {
          vaults.set(`${vault}/${key}`, [...bytes]);
          return 0;
        },
      });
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

/** The vault's key of a device's storage key, as AlloChat's. */
const STORAGE_KEY = 'storage-key';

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

  /** `exportSealed` / `restoreSealed`, under the storage key the vault `vault` holds (`makeStorageKey`). */
  async callKeyed<T = unknown>(
    op: string,
    fields: Record<string, unknown>,
    vault: string,
  ): Promise<T> {
    const text = await (await web()).engineHandleKeyed(
      this.handle,
      JSON.stringify({ op, ...fields }),
      vault,
      STORAGE_KEY,
    );
    const reply = JSON.parse(text) as Reply;
    if (reply.error) throw new EngineError(reply.error.code, reply.error.message);
    return reply.ok as T;
  }

  /** A new storage key in the vault `vault`. */
  static async makeStorageKey(vault: string): Promise<void> {
    const code = await (await web()).makeStorageKey(vault, STORAGE_KEY);
    if (code !== 0) throw new EngineError('vault', `the vault kept no storage key (${code})`);
  }

  async free(): Promise<void> {
    await (await web()).engineFree(this.handle);
  }
}
