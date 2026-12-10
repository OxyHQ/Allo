/**
 * The Rust engine (`allo-engine`) as the web loads it: the wasm-bindgen module from `pkg/`
 * (`bun run build:wasm`), behind the same JSON boundary every host uses (`src/api.rs`).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import init, { AlloEngine } from '../pkg/allo_engine.js';

let ready: Promise<unknown> | undefined;

/** Loads the `.wasm` once (its bytes from `pkg/`, as a Worker would fetch them). */
export function loadWasm(): Promise<unknown> {
  ready ??= init({
    module_or_path: readFileSync(
      fileURLToPath(new URL('../pkg/allo_engine_bg.wasm', import.meta.url)),
    ),
  });
  return ready;
}

export const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
export const unb64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'));

export class EngineError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export type Trusted = Record<string, Array<{ id: string; signingPublicKey: string }>>;

export type Processed =
  | {
      kind: 'application';
      epoch: number;
      plaintext: Uint8Array;
      sender?: { accountId: string; instanceId: string };
    }
  | { kind: 'commit'; epoch: number; removedSelf: boolean }
  | { kind: 'proposal'; epoch: number };

export interface CommitOut {
  commit: Uint8Array;
  welcome?: Uint8Array;
  groupInfo: Uint8Array;
  epoch: number;
}

/** One OpenMLS instance, called the way the Bloom wrapper calls it. */
export class RustEngine {
  private readonly engine: AlloEngine;
  private constructor(engine: AlloEngine) {
    this.engine = engine;
  }

  static async create(): Promise<RustEngine> {
    await loadWasm();
    return new RustEngine(new AlloEngine());
  }

  static async fromState(state: Uint8Array): Promise<RustEngine> {
    await loadWasm();
    return new RustEngine(AlloEngine.fromState(b64(state)));
  }

  call<T>(request: Record<string, unknown>): T {
    const reply = JSON.parse(this.engine.handle(JSON.stringify(request))) as
      | { ok: T }
      | { error: { code: string; message: string } };
    if ('error' in reply) throw new EngineError(reply.error.code, reply.error.message);
    return reply.ok;
  }

  createIdentity(
    accountId: string,
    instanceId: string,
    key?: { secretKey: Uint8Array; publicKey: Uint8Array },
  ): { signingPublicKey: string } {
    return this.call({
      op: 'createIdentity',
      accountId,
      instanceId,
      ...(key
        ? { signingPrivateKey: b64(key.secretKey), signingPublicKey: b64(key.publicKey) }
        : {}),
    });
  }

  keyPackages(count: number): Array<{ ref: Uint8Array; wire: Uint8Array }> {
    return this.call<Array<{ ref: string; wire: string }>>({ op: 'keyPackages', count }).map(
      (k) => ({
        ref: unb64(k.ref),
        wire: unb64(k.wire),
      }),
    );
  }

  createGroup(groupId: Uint8Array): void {
    this.call({ op: 'createGroup', groupId: b64(groupId) });
  }

  commit(groupId: Uint8Array, change: { add?: Uint8Array[]; remove?: number[] }): CommitOut {
    const out = this.call<{
      commit: string;
      welcome: string | null;
      groupInfo: string;
      epoch: number;
    }>({
      op: 'commit',
      groupId: b64(groupId),
      add: (change.add ?? []).map(b64),
      remove: change.remove ?? [],
    });
    return {
      commit: unb64(out.commit),
      welcome: out.welcome ? unb64(out.welcome) : undefined,
      groupInfo: unb64(out.groupInfo),
      epoch: out.epoch,
    };
  }

  mergePending(groupId: Uint8Array): number {
    return this.call({ op: 'mergePending', groupId: b64(groupId) });
  }

  clearPending(groupId: Uint8Array): void {
    this.call({ op: 'clearPending', groupId: b64(groupId) });
  }

  groupInfo(groupId: Uint8Array): Uint8Array {
    return unb64(this.call({ op: 'groupInfo', groupId: b64(groupId) }));
  }

  joinWelcome(welcome: Uint8Array): Uint8Array {
    return unb64(this.call({ op: 'joinWelcome', welcome: b64(welcome) }));
  }

  joinExternal(groupInfo: Uint8Array, resync = false): CommitOut & { groupId: Uint8Array } {
    const out = this.call<{ groupId: string; commit: string; groupInfo: string; epoch: number }>({
      op: 'joinExternal',
      groupInfo: b64(groupInfo),
      resync,
    });
    return {
      groupId: unb64(out.groupId),
      commit: unb64(out.commit),
      groupInfo: unb64(out.groupInfo),
      epoch: out.epoch,
    };
  }

  encrypt(groupId: Uint8Array, plaintext: Uint8Array): Uint8Array {
    return unb64(this.call({ op: 'encrypt', groupId: b64(groupId), plaintext: b64(plaintext) }));
  }

  process(groupId: Uint8Array, message: Uint8Array, trusted?: Trusted): Processed {
    const out = this.call<Record<string, unknown>>({
      op: 'process',
      groupId: b64(groupId),
      message: b64(message),
      ...(trusted ? { trusted } : {}),
    });
    if (out.kind === 'application') {
      return {
        ...(out as { kind: 'application'; epoch: number }),
        plaintext: unb64(out.plaintext as string),
      } as Processed;
    }
    return out as Processed;
  }

  deleteGroup(groupId: Uint8Array): void {
    this.call({ op: 'deleteGroup', groupId: b64(groupId) });
  }

  members(
    groupId: Uint8Array,
  ): Array<{ leafIndex: number; accountId: string; instanceId: string }> {
    return this.call({ op: 'members', groupId: b64(groupId) });
  }

  epoch(groupId: Uint8Array): number {
    return this.call({ op: 'epoch', groupId: b64(groupId) });
  }

  ownLeafIndex(groupId: Uint8Array): number {
    return this.call({ op: 'ownLeafIndex', groupId: b64(groupId) });
  }

  exportState(): Uint8Array {
    return unb64(this.call({ op: 'exportState' }));
  }

  free(): void {
    this.engine.free();
  }
}
