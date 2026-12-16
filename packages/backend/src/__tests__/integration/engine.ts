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
  engineFree(handle: number): Promise<boolean>;
}

let loaded: Promise<EngineWeb> | undefined;

function web(): Promise<EngineWeb> {
  loaded ??= (import('../../../../engine/web/index.js') as Promise<EngineWeb>).catch(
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

  async free(): Promise<void> {
    await (await web()).engineFree(this.handle);
  }
}
