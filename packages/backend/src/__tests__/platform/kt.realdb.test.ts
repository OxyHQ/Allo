/**
 * The Key Transparency directory (ADR 0003, 3.2) against a real database and the real `allo-kt` binary
 * (`ALLO_KT_BIN`, built by `cargo build -p allo-kt`): queued device changes publish as signed epochs, the routes serve
 * the head, lookup, history and audit proofs, and a fresh directory rebuilds the same roots from the tables. The
 * proofs themselves are verified by the engine's tests (`packages/engine/tests/kt.rs`); here the log signature is.
 */
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { isNull } from 'drizzle-orm';
import { signOxyAppAssertion, verifyAppAssertion } from '@oxy.so/core/server';
import {
  APP_ASSERTION_HEADER,
  KT_AUDIT_MAX_EPOCHS,
  ktAuditResponseSchema,
  ktEpochResponseSchema,
  ktProofResponseSchema,
  registerDeviceResponseSchema,
} from '@allo/shared-types';
import * as schema from '../../db/schema';
import { assertKtReady, KtDirectory, setKtDirectory } from '../../services/kt/ktDirectory';
import {
  accountId,
  createPlatformHarness,
  expectParses,
  generateEd25519,
  generateX25519,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

const BIN = process.env.ALLO_KT_BIN;
if (!BIN)
  throw new Error(
    'kt.realdb.test.ts needs ALLO_KT_BIN: cargo build -p allo-kt --release in packages/engine',
  );

const ISSUER = 'https://api.oxy.so';
const KEY_ID = 'kt-test-key';
const APP = 'app-allo';
const assertionKey = generateKeyPairSync('ed25519');
const KT_KEYS = {
  vrfKey: Buffer.alloc(32, 7).toString('base64'),
  signingKey: Buffer.alloc(32, 9).toString('base64'),
};

let h: PlatformHarness;
let directory: KtDirectory;

beforeAll(async () => {
  h = await createPlatformHarness({
    devices: {
      firstPartyApps: new Set([APP]),
      verifyAssertion: (token, options) =>
        verifyAppAssertion(token, {
          ...options,
          issuer: ISSUER,
          resolvePublicKey: async (kid) => (kid === KEY_ID ? assertionKey.publicKey : undefined),
        }),
    },
  });
}, 180_000);

afterAll(async () => {
  setKtDirectory(null);
  await directory?.close();
  await h?.drop();
});

async function register(account: string) {
  const now = Math.floor(Date.now() / 1000);
  const token = signOxyAppAssertion(
    {
      iss: ISSUER,
      aud: 'oxy-apps',
      sub: account,
      sid: `fixture-${account}`,
      app: APP,
      platform: 'android',
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
    },
    { keyId: KEY_ID, privateKey: assertionKey.privateKey },
  );
  const res = await request(h.app)
    .post('/v1/devices')
    .set(USER_HEADER, account)
    .set(APP_ASSERTION_HEADER, token)
    .send({
      platform: 'android',
      displayName: 'Pixel',
      signingPublicKey: generateEd25519().publicKeyBase64,
      transferPublicKey: generateX25519().publicKeyBase64,
    });
  return expectParses(registerDeviceResponseSchema, res.body);
}

/** Publishes until nothing waits (a publish scheduled by a route may have taken the batch first). */
async function drain(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await directory.publishPending();
    const waiting = await h.db
      .select()
      .from(schema.deviceDirectoryUpdates)
      .where(isNull(schema.deviceDirectoryUpdates.publishedEpoch));
    if (waiting.length === 0) return;
    await Bun.sleep(100);
  }
  throw new Error('the queue never drained');
}

function signedBy(
  signingPublicKey: string,
  epoch: number,
  rootHash: string,
  signature: string,
): boolean {
  const key = createPublicKey({
    key: Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(signingPublicKey, 'base64'),
    ]),
    format: 'der',
    type: 'spki',
  });
  const message = Buffer.concat([
    Buffer.from(`allo-kt-epoch-v1\n${epoch}\n`),
    Buffer.from(rootHash, 'base64'),
  ]);
  return verify(null, message, key, Buffer.from(signature, 'base64'));
}

describe('Key Transparency', () => {
  it('publishes device changes as signed epochs, serves proofs, and rebuilds from the tables', async () => {
    const alice = accountId();
    const bob = accountId();
    await register(alice);
    const aliceSecond = await register(alice);
    await register(bob);

    directory = new KtDirectory(KT_KEYS, { db: h.db, binary: BIN });
    setKtDirectory(directory);
    await drain();

    const head = expectParses(
      ktEpochResponseSchema,
      (await request(h.app).get('/v1/kt/epoch').set(USER_HEADER, alice)).body,
    );
    expect(head.epoch).toBeGreaterThanOrEqual(1);
    expect(signedBy(head.signingPublicKey, head.epoch, head.rootHash, head.signature)).toBe(true);

    const lookup = await request(h.app).get(`/v1/kt/lookup/${alice}`).set(USER_HEADER, bob);
    expect(lookup.status).toBe(200);
    const proof = expectParses(ktProofResponseSchema, lookup.body);
    expect(proof.epoch).toBe(head.epoch);
    expect(proof.proof.length).toBeGreaterThan(0);

    // Removing a device is a new epoch, which only appends.
    await request(h.app).delete(`/v1/instances/${aliceSecond.device.id}`).set(USER_HEADER, alice);
    await drain();
    const after = expectParses(
      ktEpochResponseSchema,
      (await request(h.app).get('/v1/kt/epoch').set(USER_HEADER, alice)).body,
    );
    expect(after.epoch).toBeGreaterThan(head.epoch);
    const audit = await request(h.app)
      .get(`/v1/kt/audit?from=${head.epoch}&to=${after.epoch}`)
      .set(USER_HEADER, alice);
    expect(audit.status).toBe(200);
    const chain = expectParses(ktAuditResponseSchema, audit.body);
    expect(chain.proof.length).toBeGreaterThan(0);
    // Every epoch the proof chains, signed, from `from` to `to`: a client checks each signature and the proof over them.
    expect(chain.epochs.map((e) => e.epoch)).toEqual(
      Array.from({ length: after.epoch - head.epoch + 1 }, (_, i) => head.epoch + i),
    );
    expect(chain.epochs[0].rootHash).toBe(head.rootHash);
    expect(chain.epochs[chain.epochs.length - 1].rootHash).toBe(after.rootHash);
    for (const e of chain.epochs) {
      expect(signedBy(head.signingPublicKey, e.epoch, e.rootHash, e.signature)).toBe(true);
    }
    const tooFar = await request(h.app)
      .get(`/v1/kt/audit?from=1&to=${2 + KT_AUDIT_MAX_EPOCHS}`)
      .set(USER_HEADER, alice);
    expect(tooFar.status).toBe(400);

    // The same latest root and keys in public, with no session (ADR 0003, 3.2).
    const open = expectParses(
      ktEpochResponseSchema,
      (await request(h.app).get('/public/kt/epoch')).body,
    );
    expect(open).toEqual(after);
    const history = expectParses(
      ktProofResponseSchema,
      (await request(h.app).get(`/v1/kt/history/${alice}`).set(USER_HEADER, alice)).body,
    );
    expect(history.epoch).toBe(after.epoch);

    // An account the log never published (a person with no device yet) is not_found, never a 500: the client hands Allo a link.
    const nobody = '0123456789abcdef01234567';
    for (const path of [`/v1/kt/lookup/${nobody}`, `/v1/kt/history/${nobody}`]) {
      const missing = await request(h.app).get(path).set(USER_HEADER, alice);
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('not_found');
    }

    // A fresh directory (another task, a restart) rebuilds every epoch from the tables and lands on the same root.
    const rebuilt = new KtDirectory(KT_KEYS, { db: h.db, binary: BIN });
    const again = await rebuilt.head();
    expect(again.epoch).toBe(after.epoch);
    expect(again.rootHash).toBe(after.rootHash);
    await rebuilt.close();

    const stored = await h.db.select().from(schema.ktEpochs);
    expect(stored.map((e) => e.epoch).sort((a, b) => a - b)).toEqual(
      Array.from({ length: after.epoch }, (_, i) => i + 1),
    );
  });

  it('starts allo-kt again after it dies, rebuilding the same root', async () => {
    const supervised = new KtDirectory(KT_KEYS, { db: h.db, binary: BIN });
    const before = await supervised.head();
    const pid = supervised.childPid();
    expect(pid).not.toBeNull();
    process.kill(pid as number, 'SIGKILL');
    for (let i = 0; i < 50 && supervised.childPid() !== null; i++) await Bun.sleep(20);
    expect(supervised.childPid()).toBeNull();
    expect(supervised.restarts).toBe(1);

    const after = await supervised.head();
    expect(after).toEqual(before);
    expect(supervised.childPid()).not.toBe(pid);
    // Closing on purpose is not a crash.
    await supervised.close();
    expect(supervised.restarts).toBe(1);
  });

  it('refuses to boot in production without the keys, and proves allo-kt runs when they are set', async () => {
    const saved = { ...process.env };
    const logged: string[] = [];
    const log = { info: (m: string) => logged.push(m), warn: (m: string) => logged.push(m) };
    try {
      setKtDirectory(null);
      delete process.env.ALLO_KT_VRF_KEY;
      delete process.env.ALLO_KT_SIGNING_KEY;
      await expect(assertKtReady(true, log)).rejects.toThrow(
        'Key Transparency is required in production',
      );
      await assertKtReady(false, log);
      expect(logged.some((m) => m.startsWith('[KT] off'))).toBe(true);

      setKtDirectory(new KtDirectory(KT_KEYS, { db: h.db, binary: '/nonexistent/allo-kt' }));
      await expect(assertKtReady(true, log)).rejects.toThrow();

      setKtDirectory(directory);
      await assertKtReady(true, log);
      expect(logged).toContain('[KT] directory ready');
    } finally {
      process.env = saved;
      setKtDirectory(directory);
    }
  });

  it('answers unavailable when the directory is not configured', async () => {
    setKtDirectory(null);
    const saved = { ...process.env };
    delete process.env.ALLO_KT_VRF_KEY;
    delete process.env.ALLO_KT_SIGNING_KEY;
    const res = await request(h.app).get('/v1/kt/epoch').set(USER_HEADER, accountId());
    expect(res.status).toBe(503);
    process.env = saved;
    setKtDirectory(directory);
  });
});
