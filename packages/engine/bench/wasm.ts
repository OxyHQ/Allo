/**
 * The web build's numbers (ADR 0003, 2.3), the same scenario as `src/bin/bench.rs`: a 1:1 group,
 * 100 messages, the saved state reopened. `bun bench/wasm.ts` (JavaScriptCore, Safari's engine) or
 * `node bench/wasm.ts` (V8, Chrome's), after `bun run build:wasm`.
 */
import {
  engineCreate,
  engineHandle,
  engineHandleKeyed,
  makeStorageKey,
  useVault,
} from '../web/index.js';

const now = () => performance.now();
const fmt = (ms: number) => `${ms.toFixed(1)} ms`;
const runtime = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`;
const group = Buffer.from('bench-group').toString('base64');
const body = 'x'.repeat(120);

async function call<T>(engine: number, request: Record<string, unknown>): Promise<T> {
  const reply = JSON.parse(await engineHandle(engine, JSON.stringify(request)));
  if (reply.error) throw new Error(`${reply.error.code}: ${reply.error.message}`);
  return reply.ok as T;
}

let t = now();
const alice = await engineCreate();
console.log(`[${runtime}] wasm load + instantiate + first engine: ${fmt(now() - t)}`);
const bob = await engineCreate();
await call(alice, { op: 'createIdentity', accountId: 'alice', instanceId: 'a1' });
await call(bob, { op: 'createIdentity', accountId: 'bob', instanceId: 'b1' });

t = now();
const packages = await call<Array<{ wire: string }>>(bob, { op: 'keyPackages', count: 100 });
console.log(`100 key packages: ${fmt(now() - t)}`);

await call(alice, { op: 'createGroup', groupId: group });
const commit = await call<{ welcome: string }>(alice, {
  op: 'commit',
  groupId: group,
  add: [packages[0].wire],
});
await call(alice, { op: 'mergePending', groupId: group });
await call(bob, { op: 'joinWelcome', welcome: commit.welcome });

t = now();
const sealed: string[] = [];
for (let i = 0; i < 100; i++)
  sealed.push(await call<string>(alice, { op: 'encrypt', groupId: group, text: body }));
console.log(`encrypt 100: ${fmt(now() - t)}`);

// What an app keeps: the state sealed under its storage key, which the engine reads from the vault itself (an app's engine exports
// nothing in the clear, and takes no key from the page). The bench's vault is memory.
const kept = new Map<string, number[]>();
useVault({
  secretVaultGet: async (vault, key) => [
    ...(kept.has(`${vault}/${key}`) ? [0, ...(kept.get(`${vault}/${key}`) ?? [])] : [1]),
  ],
  secretVaultPut: async (vault, key, bytes) => {
    kept.set(`${vault}/${key}`, [...bytes]);
    return 0;
  },
});
await makeStorageKey('bench', 'storage-key');
async function keyed<T>(engine: number, request: Record<string, unknown>): Promise<T> {
  const reply = JSON.parse(
    await engineHandleKeyed(engine, JSON.stringify(request), 'bench', 'storage-key'),
  );
  if (reply.error) throw new Error(`${reply.error.code}: ${reply.error.message}`);
  return reply.ok as T;
}
const saved = await keyed<string>(bob, { op: 'exportSealed' });
t = now();
const reopened = await engineCreate();
await keyed(reopened, { op: 'restoreSealed', sealed: saved });
await call(reopened, { op: 'process', groupId: group, message: sealed[0] });
const first = now() - t;
for (const message of sealed.slice(1))
  await call(reopened, { op: 'process', groupId: group, message });
console.log(`open saved state + decrypt 100: ${fmt(now() - t)} (first decrypt ${fmt(first)})`);
