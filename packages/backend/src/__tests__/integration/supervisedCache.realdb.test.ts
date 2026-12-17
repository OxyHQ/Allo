/**
 * A supervised account's device, over the real engine, database, HTTP and shared Oxy SDK authority transport: Oxy's
 * live decision withholds a conversation's deliveries from the sync stream while its contact is not approved (or Oxy
 * cannot answer), and the device keeps its keys and its conversations through it.
 */
import { afterAll, beforeAll, beforeEach, expect, it } from 'bun:test';
import { safetyFixture } from '../platform/oxySafetyFixture';
import type { TestDevice } from './device';
import { Harness, stopAll, waitFor, waitForText, waitHeld, waitSameEpoch } from './harness';

const h = new Harness();
const devices: TestDevice[] = [];
beforeAll(() => h.boot(), 180_000);
beforeEach(() => safetyFixture.reset());
afterAll(async () => {
  await stopAll(...devices);
  await h.shutdown();
});

it('withholds a revoked contact’s deliveries over sync and in an outage, then delivers them once approved again, without erasing keys', async () => {
  const aId = h.account('child');
  const bId = h.account('contact');
  const a = await h.install(aId, 'Child');
  const b = await h.install(bId, 'Contact');
  devices.push(a, b);
  await b.send('Private historical message', aId);
  const conversation = b.heldWith(aId)!;
  await waitForText(a, conversation.id, 'Private historical message');
  const saved = await a.quit();

  // Supervised, with the contact approved: the device reads as before.
  safetyFixture.supervised.add(aId);
  safetyFixture.contacts.add(safetyFixture.pair(aId, bId));
  const supervised = await h.reopen(saved, { socket: false });
  devices.push(supervised);
  expect(supervised.deviceId).toBe(a.deviceId);
  expect(supervised.texts(conversation.id)).toEqual(['Private historical message']);
  await b.reply('approved while supervised', conversation.id);
  await waitForText(supervised, conversation.id, 'approved while supervised');
  const epoch = await supervised.epoch(conversation.id);

  // The contact sends while still approved; then the approval goes. The stream withholds the message, and the
  // supervised device cannot write to the contact either.
  await b.reply('sent before the revocation', conversation.id);
  safetyFixture.contacts.clear();
  await supervised.sync();
  expect(supervised.texts(conversation.id)).not.toContain('sent before the revocation');
  await expect(supervised.reply('blocked draft', conversation.id)).rejects.toMatchObject({
    status: 403,
  });

  // Oxy unavailable: the stream fails closed, nothing is delivered.
  safetyFixture.unavailable = true;
  await expect(supervised.sync()).rejects.toMatchObject({ status: 503 });
  expect(supervised.texts(conversation.id)).not.toContain('sent before the revocation');
  safetyFixture.unavailable = false;

  // Approved again: the withheld delivery was never acked past, so it arrives; the group never moved.
  safetyFixture.contacts.add(safetyFixture.pair(aId, bId));
  await waitForText(supervised, conversation.id, 'sent before the revocation');
  expect(await supervised.epoch(conversation.id)).toBe(epoch);

  // A restart opens the same device, with its keys and what it read.
  const restored = await h.reopen(await supervised.quit());
  devices.push(restored);
  expect(restored.deviceId).toBe(a.deviceId);
  expect(restored.texts(conversation.id)).toEqual([
    'Private historical message',
    'approved while supervised',
    'sent before the revocation',
  ]);
  await b.reply('after the restart', conversation.id);
  await waitForText(restored, conversation.id, 'after the restart');
}, 60_000);

it('advances past whole withheld sync pages to an approved conversation, and gets the held conversation whole, in order, once it is approved', async () => {
  const aId = h.account('paged-child');
  const bId = h.account('historical-contact');
  const cId = h.account('allowed-contact');
  const a = await h.install(aId, 'Child');
  const b = await h.install(bId, 'Owner');
  const c = await h.install(cId, 'Allowed');
  devices.push(a, b, c);
  await b.send('hello child', aId);
  const withB = b.heldWith(aId)!;
  await c.send('hello from c', aId);
  const withC = c.heldWith(aId)!;
  await waitForText(a, withB.id, 'hello child');
  await waitForText(a, withC.id, 'hello from c');
  const saved = await a.quit();
  const originalEpoch = (await b.epoch(withB.id))!;

  // While the child is away: 205 messages, a commit (the contact's second device joins), one more message; then a
  // message in the approved conversation, last in the child's stream.
  for (let n = 0; n < 205; n++) await b.reply(`withheld-${n}`, withB.id);
  const b2 = await h.install(bId, 'Owner laptop');
  devices.push(b2);
  expect(b2.held(withB.id)).toBeDefined();
  await waitSameEpoch(withB.id, [b, b2]);
  expect(await b.epoch(withB.id)).toBe(originalEpoch + 1);
  await b.reply('after unseen membership commit', withB.id);
  await c.reply('allowed after withheld page', withC.id);

  // Supervised, with only C approved: two whole pages withheld, then C's message.
  safetyFixture.supervised.add(aId);
  safetyFixture.contacts.add(safetyFixture.pair(aId, cId));
  const supervised = await h.reopen(saved, { socket: false });
  devices.push(supervised);
  await waitForText(supervised, withC.id, 'allowed after withheld page');
  expect(supervised.texts(withB.id)).toEqual(['hello child']);
  expect(await supervised.epoch(withB.id)).toBe(originalEpoch);
  await supervised.stop();

  // B approved: the deliveries the policy held (the 205 messages, the commit, the message after it) come back into the
  // child's stream after its cursor, in their order, so its device follows the commit like any other member: nothing is
  // lost and it never has to resync from the stored GroupInfo.
  safetyFixture.contacts.add(safetyFixture.pair(aId, bId));
  const restored = await h.reopen(await supervised.saved());
  devices.push(restored);
  await b.reply('after reauthorization', withB.id);
  await waitFor(async () => {
    await restored.sync();
    return restored.texts(withB.id).includes('after reauthorization');
  }, 30_000);
  const texts = restored.texts(withB.id);
  for (const text of ['withheld-0', 'withheld-204', 'after unseen membership commit'])
    expect(texts).toContain(text);
  expect(texts.indexOf('withheld-204')).toBeLessThan(
    texts.indexOf('after unseen membership commit'),
  );
  expect(texts.indexOf('after unseen membership commit')).toBeLessThan(
    texts.indexOf('after reauthorization'),
  );
  const resyncs = (await h.eventsOf(withB.id)).filter(
    (e) => e.kind === 'mls_commit' && e.senderInstanceId === restored.deviceId,
  );
  expect(resyncs).toHaveLength(0);
  const epoch = await waitSameEpoch(withB.id, [b, b2, restored]);
  expect(epoch).toBe(originalEpoch + 1);
  await waitHeld(restored, withB.id);
  await b.reply('after the release', withB.id);
  await waitForText(restored, withB.id, 'after the release');
}, 120_000);
