/**
 * Phase-0 numbers for the web build (ADR 0003, 2.3): the same scenario as `src/bin/bench.rs`, on the
 * wasm engine and on `@allo/core`'s ts-mls for comparison. `bun interop/bench.ts` (JavaScriptCore,
 * Safari's engine) or `node interop/bench.ts` (V8, Chrome's).
 */
import { CryptoEngine, generateSigningKey } from '@allo/core';
import { RustEngine, loadWasm } from './rust.ts';

const now = () => performance.now();
const fmt = (ms: number) => `${ms.toFixed(1)} ms`;
const runtime = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`;
const body = new TextEncoder().encode('x'.repeat(120));
const g = new TextEncoder().encode('bench-group');

let t = now();
await loadWasm();
console.log(`[${runtime}] wasm load + instantiate: ${fmt(now() - t)}`);

{
  t = now();
  const alice = await RustEngine.create();
  alice.createIdentity('alice', 'a1');
  const bob = await RustEngine.create();
  bob.createIdentity('bob', 'b1');
  const kps = bob.keyPackages(100);
  console.log(`OpenMLS wasm  100 key packages: ${fmt(now() - t)}`);
  alice.createGroup(g);
  const out = alice.commit(g, { add: [kps[0].wire] });
  alice.mergePending(g);
  if (!out.welcome) throw new Error('no welcome');
  bob.joinWelcome(out.welcome);
  t = now();
  const cts = Array.from({ length: 100 }, () => alice.encrypt(g, body));
  console.log(`OpenMLS wasm  encrypt 100: ${fmt(now() - t)}`);
  const state = bob.exportState();
  t = now();
  const reopened = await RustEngine.fromState(state);
  const first = reopened.process(g, cts[0]);
  const firstMs = now() - t;
  for (const ct of cts.slice(1)) reopened.process(g, ct);
  console.log(
    `OpenMLS wasm  open state (${state.length} B) + decrypt 100: ${fmt(now() - t)} (first decrypt ${fmt(firstMs)}, ${first.kind})`,
  );
}

{
  const ts = await CryptoEngine.create();
  t = now();
  const alice = ts.createIdentity({
    accountId: 'alice',
    instanceId: 'a1',
    signingKey: generateSigningKey(),
  });
  const bob = ts.createIdentity({
    accountId: 'bob',
    instanceId: 'b1',
    signingKey: generateSigningKey(),
  });
  const kps = await ts.generateKeyPackages(bob, 100);
  console.log(`ts-mls        100 key packages: ${fmt(now() - t)}`);
  let a = await ts.createGroup(alice, g);
  const out = await ts.addMembers(a, [kps[0].publicWire]);
  a = out.next;
  if (!out.welcome) throw new Error('no welcome');
  let b = await ts.joinFromWelcome(out.welcome, kps[0]);
  t = now();
  const cts: Uint8Array[] = [];
  for (let i = 0; i < 100; i++) {
    const r = await ts.encryptApplication(a, body);
    a = r.next;
    cts.push(r.ciphertext);
  }
  console.log(`ts-mls        encrypt 100: ${fmt(now() - t)}`);
  const saved = ts.serializeGroup(b);
  t = now();
  b = ts.deserializeGroup(saved);
  for (const ct of cts) b = (await ts.processIncoming(b, ct)).next;
  console.log(`ts-mls        open state (${saved.length} B) + decrypt 100: ${fmt(now() - t)}`);
}
