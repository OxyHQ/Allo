/**
 * OpenMLS (`allo-engine`, as the web runs it: wasm) and ts-mls (`@allo/core`'s `CryptoEngine`) in the
 * same groups, both directions (ADR 0003, 2.4 and phase 0). Same ciphersuite, credential and wire
 * format, so a group made by either engine continues on the other: Welcome joins, application
 * messages, add and remove commits, removal, epoch gating and a restored state. External joins
 * across engines wait on one encoding difference (the known-gap test). External joins, resyncs and
 * the admission rule on OpenMLS alone are `tests/engine.rs`. What a group carries on the wire is the
 * only contract; neither engine reads the other's state.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import {
  CryptoEngine,
  FutureEpochError,
  type GroupState,
  type Identity,
  type JoinerAdmission,
  generateSigningKey,
} from '@allo/core';
import { type CommitOut, RustEngine, b64, loadWasm } from './rust';

const enc = new TextEncoder();
const dec = new TextDecoder();
const text = (s: string) => enc.encode(s);

let ts: CryptoEngine;

beforeAll(async () => {
  await loadWasm();
  ts = await CryptoEngine.create();
});

/** A ts-mls instance: its identity, and its one group's live state. */
class TsMember {
  state!: GroupState;
  pending?: GroupState;
  readonly identity: Identity;
  constructor(accountId: string, instanceId: string, signingKey = generateSigningKey()) {
    this.identity = ts.createIdentity({ accountId, instanceId, signingKey });
  }
  async encrypt(s: string): Promise<Uint8Array> {
    const out = await ts.encryptApplication(this.state, text(s));
    this.state = out.next;
    return out.ciphertext;
  }
  async open(message: Uint8Array, admission?: JoinerAdmission): Promise<string> {
    const out = await ts.processIncoming(this.state, message, admission);
    this.state = out.next;
    expect(out.kind).toBe('application');
    return dec.decode(out.plaintext);
  }
  async apply(message: Uint8Array, admission?: JoinerAdmission) {
    const out = await ts.processIncoming(this.state, message, admission);
    this.state = out.next;
    return out;
  }
}

/** One OpenMLS instance in one group. */
async function rust(
  accountId: string,
  instanceId: string,
  key?: Parameters<RustEngine['createIdentity']>[2],
) {
  const e = await RustEngine.create();
  const id = e.createIdentity(accountId, instanceId, key);
  return { e, signingPublicKey: id.signingPublicKey };
}

function openRust(e: RustEngine, groupId: Uint8Array, message: Uint8Array): string {
  const out = e.process(groupId, message);
  if (out.kind !== 'application')
    throw new Error(`expected an application message, got ${out.kind}`);
  return dec.decode(out.plaintext);
}

/** A Welcome every add commit carries. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected a value');
  return value;
}

const gid = (name: string) => text(`interop-${name}-${crypto.randomUUID()}`);

describe('Welcome joins across engines', () => {
  test('ts-mls creates, OpenMLS joins by Welcome, both directions', async () => {
    const alice = new TsMember('alice', 'a1');
    const bob = await rust('bob', 'b1');
    const groupId = gid('ts-creates');
    alice.state = await ts.createGroup(alice.identity, groupId);
    const [kp] = bob.e.keyPackages(1);
    const out = await ts.addMembers(alice.state, [kp.wire]);
    alice.state = out.next;
    expect(out.welcome).toBeDefined();
    // The Welcome names the KeyPackageRef OpenMLS computed: the same bytes on both sides.
    expect(ts.welcomeRefs(must(out.welcome)).map(b64)).toEqual([b64(kp.ref)]);
    expect(b64(bob.e.joinWelcome(must(out.welcome)))).toBe(b64(groupId));
    expect(bob.e.epoch(groupId)).toBe(ts.epochOf(alice.state));

    expect(openRust(bob.e, groupId, await alice.encrypt('hello from ts-mls'))).toBe(
      'hello from ts-mls',
    );
    expect(await alice.open(bob.e.encrypt(groupId, text('hello from OpenMLS')))).toBe(
      'hello from OpenMLS',
    );
    // Each sees the same members.
    const fromTs = ts
      .membersOf(alice.state)
      .map((m) => `${m.leafIndex}:${m.accountId}:${m.instanceId}`);
    const fromRust = bob.e
      .members(groupId)
      .map((m) => `${m.leafIndex}:${m.accountId}:${m.instanceId}`);
    expect(fromRust).toEqual(fromTs);
  });

  test('OpenMLS creates, ts-mls joins by Welcome, both directions', async () => {
    const alice = await rust('alice', 'a1');
    const bob = new TsMember('bob', 'b1');
    const groupId = gid('rust-creates');
    alice.e.createGroup(groupId);
    const [kp] = await ts.generateKeyPackages(bob.identity, 1);
    const out = alice.e.commit(groupId, { add: [kp.publicWire] });
    expect(out.welcome).toBeDefined();
    expect(ts.welcomeRefs(must(out.welcome)).map(b64)).toEqual([b64(kp.ref)]);
    alice.e.mergePending(groupId);
    bob.state = await ts.joinFromWelcome(must(out.welcome), kp);
    expect(ts.epochOf(bob.state)).toBe(alice.e.epoch(groupId));

    expect(await bob.open(alice.e.encrypt(groupId, text('hello from OpenMLS')))).toBe(
      'hello from OpenMLS',
    );
    expect(openRust(alice.e, groupId, await bob.encrypt('hello from ts-mls'))).toBe(
      'hello from ts-mls',
    );
  });
});

describe('an existing ts-mls group continues on OpenMLS', () => {
  test('a new OpenMLS device is added by a ts-mls commit, then commits and messages cross both ways', async () => {
    // The group as production has it today: three ts-mls accounts, a few epochs, messages.
    const alice = new TsMember('alice', 'a1');
    const bob = new TsMember('bob', 'b1');
    const carol = new TsMember('carol', 'c1');
    const groupId = gid('existing');
    alice.state = await ts.createGroup(alice.identity, groupId);
    const [bobKp] = await ts.generateKeyPackages(bob.identity, 1);
    let out = await ts.addMembers(alice.state, [bobKp.publicWire]);
    alice.state = out.next;
    bob.state = await ts.joinFromWelcome(must(out.welcome), bobKp);
    const [carolKp] = await ts.generateKeyPackages(carol.identity, 1);
    out = await ts.addMembers(alice.state, [carolKp.publicWire]);
    alice.state = out.next;
    await bob.apply(out.commit);
    carol.state = await ts.joinFromWelcome(must(out.welcome), carolKp);
    expect(await bob.open(await alice.encrypt('before the switch'))).toBe('before the switch');

    // Bob's new Bloom device (an OpenMLS instance of the same account) is added by a member's commit.
    const bobBloom = await rust('bob', 'b2');
    const [bloomKp] = bobBloom.e.keyPackages(1);
    out = await ts.addMembers(bob.state, [bloomKp.wire]);
    bob.state = out.next;
    for (const m of [alice, carol]) expect((await m.apply(out.commit)).kind).toBe('commit');
    bobBloom.e.joinWelcome(must(out.welcome));
    expect(bobBloom.e.epoch(groupId)).toBe(ts.epochOf(alice.state));

    // Messages, every direction.
    const fromBloom = bobBloom.e.encrypt(groupId, text('from the Bloom device'));
    for (const m of [alice, bob, carol])
      expect(await m.open(fromBloom)).toBe('from the Bloom device');
    expect(openRust(bobBloom.e, groupId, await carol.encrypt('from ts-mls'))).toBe('from ts-mls');

    // OpenMLS commits (adds dave, a ts-mls instance) and ts-mls follows.
    const dave = new TsMember('dave', 'd1');
    const [daveKp] = await ts.generateKeyPackages(dave.identity, 1);
    const add = bobBloom.e.commit(groupId, { add: [daveKp.publicWire] });
    bobBloom.e.mergePending(groupId);
    for (const m of [alice, bob, carol]) expect((await m.apply(add.commit)).kind).toBe('commit');
    dave.state = await ts.joinFromWelcome(must(add.welcome), daveKp);
    expect(await dave.open(bobBloom.e.encrypt(groupId, text('welcome dave')))).toBe('welcome dave');

    // ts-mls commits (removes carol) and OpenMLS follows.
    const removal = await ts.removeMembers(alice.state, [ts.ownLeafIndex(carol.state)]);
    alice.state = removal.next;
    expect(bobBloom.e.process(groupId, removal.commit)).toMatchObject({
      kind: 'commit',
      removedSelf: false,
    });
    for (const m of [bob, dave]) await m.apply(removal.commit);
    expect((await carol.apply(removal.commit)).removedSelf).toBe(true);
    expect(openRust(bobBloom.e, groupId, await alice.encrypt('carol is gone'))).toBe(
      'carol is gone',
    );
    expect(
      bobBloom.e
        .members(groupId)
        .map((m) => m.accountId)
        .sort(),
    ).toEqual(['alice', 'bob', 'bob', 'dave']);

    // The old device leaves; the group goes on with the Bloom device alone for bob.
    const bobLeaves = bobBloom.e.commit(groupId, { remove: [ts.ownLeafIndex(bob.state)] });
    bobBloom.e.mergePending(groupId);
    expect((await bob.apply(bobLeaves.commit)).removedSelf).toBe(true);
    for (const m of [alice, dave]) await m.apply(bobLeaves.commit);
    expect(await alice.open(bobBloom.e.encrypt(groupId, text('only on Bloom now')))).toBe(
      'only on Bloom now',
    );
  });

  /**
   * Phase-0 finding (ADR 0003, decision log): ts-mls 1.6.4, which `@allo/core` pins, writes the
   * GroupInfo `external_pub` extension as the bare 32-byte key; RFC 9420 section 12.4.3.2 makes it
   * an `HPKEPublicKey<V>` (a length, then the key: 33 bytes), as OpenMLS writes it and ts-mls 2.0.0
   * now does. So neither engine reads the other's GroupInfo, and an external join (a new device, a
   * resync) cannot cross engines until `@allo/core` takes the fixed encoding. Welcome joins, commits
   * and messages are unaffected (above). When this test fails, the encodings agree: turn the
   * cross-engine external-join scenarios on.
   */
  test('known gap: GroupInfo external_pub encoding differs (ts-mls 1.6.4 vs RFC 9420)', async () => {
    const alice = new TsMember('alice', 'a1');
    const groupId = gid('gap');
    alice.state = await ts.createGroup(alice.identity, groupId);
    const tsInfo = await ts.publishGroupInfo(alice.state);
    const bobRust = await rust('bob', 'b1');
    expect(() => bobRust.e.joinExternal(tsInfo)).toThrow(/not an MLS message/);

    const carol = await rust('carol', 'c1');
    carol.e.createGroup(groupId);
    const dave = new TsMember('dave', 'd1');
    await expect(
      ts.joinExternal(dave.identity, carol.e.groupInfo(groupId), { resync: false }),
    ).rejects.toThrow(/could not be joined/);
  });
});

describe('epoch gating and removal across engines', () => {
  test('OpenMLS holds a future-epoch message from ts-mls and opens it after the commit', async () => {
    const alice = new TsMember('alice', 'a1');
    const bob = await rust('bob', 'b1');
    const groupId = gid('epochs');
    alice.state = await ts.createGroup(alice.identity, groupId);
    const [kp] = bob.e.keyPackages(2);
    let out = await ts.addMembers(alice.state, [kp.wire]);
    alice.state = out.next;
    bob.e.joinWelcome(must(out.welcome));
    const carol = await rust('carol', 'c1');
    const [carolKp] = carol.e.keyPackages(1);
    out = await ts.addMembers(alice.state, [carolKp.wire]);
    alice.state = out.next;
    const early = await alice.encrypt('sent at the new epoch');
    expect(() => bob.e.process(groupId, early)).toThrow(/future_epoch/);
    expect(bob.e.process(groupId, out.commit)).toMatchObject({ kind: 'commit' });
    expect(openRust(bob.e, groupId, early)).toBe('sent at the new epoch');
    carol.e.joinWelcome(must(out.welcome));
    expect(openRust(carol.e, groupId, await alice.encrypt('hi carol'))).toBe('hi carol');
  });

  test('ts-mls holds a future-epoch message from OpenMLS', async () => {
    const alice = await rust('alice', 'a1');
    const bob = new TsMember('bob', 'b1');
    const carol = new TsMember('carol', 'c1');
    const groupId = gid('epochs-2');
    alice.e.createGroup(groupId);
    const [bobKp] = await ts.generateKeyPackages(bob.identity, 1);
    let out: CommitOut = alice.e.commit(groupId, { add: [bobKp.publicWire] });
    alice.e.mergePending(groupId);
    bob.state = await ts.joinFromWelcome(must(out.welcome), bobKp);
    const [carolKp] = await ts.generateKeyPackages(carol.identity, 1);
    out = alice.e.commit(groupId, { add: [carolKp.publicWire] });
    alice.e.mergePending(groupId);
    const early = alice.e.encrypt(groupId, text('early'));
    await expect(ts.processIncoming(bob.state, early)).rejects.toBeInstanceOf(FutureEpochError);
    await bob.apply(out.commit);
    expect(await bob.open(early)).toBe('early');
  });

  test('OpenMLS removing a ts-mls member ends its reading, and the other way', async () => {
    const alice = await rust('alice', 'a1');
    const bob = new TsMember('bob', 'b1');
    const groupId = gid('removal');
    alice.e.createGroup(groupId);
    const [kp] = await ts.generateKeyPackages(bob.identity, 1);
    const add = alice.e.commit(groupId, { add: [kp.publicWire] });
    alice.e.mergePending(groupId);
    bob.state = await ts.joinFromWelcome(must(add.welcome), kp);
    const removal = alice.e.commit(groupId, { remove: [ts.ownLeafIndex(bob.state)] });
    alice.e.mergePending(groupId);
    expect((await bob.apply(removal.commit)).removedSelf).toBe(true);
    await expect(
      ts.processIncoming(bob.state, alice.e.encrypt(groupId, text('gone'))),
    ).rejects.toThrow();

    const carol = new TsMember('carol', 'c1');
    const dave = await rust('dave', 'd1');
    const groupId2 = gid('removal-2');
    carol.state = await ts.createGroup(carol.identity, groupId2);
    const [daveKp] = dave.e.keyPackages(1);
    const out = await ts.addMembers(carol.state, [daveKp.wire]);
    carol.state = out.next;
    dave.e.joinWelcome(must(out.welcome));
    const r = await ts.removeMembers(carol.state, [dave.e.ownLeafIndex(groupId2)]);
    carol.state = r.next;
    expect(dave.e.process(groupId2, r.commit)).toMatchObject({ kind: 'commit', removedSelf: true });
  });

  test('an OpenMLS state saved and restored keeps reading a ts-mls group', async () => {
    const alice = new TsMember('alice', 'a1');
    const bob = await rust('bob', 'b1');
    const groupId = gid('restore');
    alice.state = await ts.createGroup(alice.identity, groupId);
    const [kp] = bob.e.keyPackages(1);
    const out = await ts.addMembers(alice.state, [kp.wire]);
    alice.state = out.next;
    bob.e.joinWelcome(must(out.welcome));
    const restored = await RustEngine.fromState(bob.e.exportState());
    expect(openRust(restored, groupId, await alice.encrypt('after restart'))).toBe('after restart');
  });
});
