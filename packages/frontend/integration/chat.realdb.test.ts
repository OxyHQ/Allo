import 'fake-indexeddb/auto';
import { afterAll, beforeAll, afterEach, expect, it } from 'bun:test';
import { Harness, waitFor } from '../../backend/src/__tests__/integration/harness';
import { harnessAssertion } from '../../backend/src/__tests__/platform/harness';
import { registerFixtureActor } from '../../backend/src/__tests__/platform/oxySafetyFixture';
import { AlloChat } from '../lib/chat/chat';
import { unwrap, type Installation } from '../lib/chat/engine';
import { deviceState } from '../worker/device-state';
import { secretVaultGet } from '../worker/storage/secret-vault';

const server = new Harness();
const sessions: AlloChat[] = [];
beforeAll(() => server.boot(), 180_000);
afterEach(async () => {
  for (const chat of sessions.splice(0)) await chat.stop();
});
afterAll(() => server.shutdown());
const metadata = new Map<string, string>();
const locks = new Map<string, Promise<unknown>>();

function session(account: string, current = () => account, installation = account) {
  const dispatch = deviceState();
  const device: Installation = {
    async request(command) {
      // A separate browser profile has independent web storage on the same origin.
      // Partition only the test vault name, leaving Oxy and protocol account IDs intact.
      const reply = await dispatch(
        command.action === 'open' ? { ...command, account: installation } : command,
      );
      if (command.action === 'open') {
        unwrap(await dispatch({ action: 'call', op: 'ktUseLog', fields: await server.ktLog() }));
      }
      return reply;
    },
    read: (key) => metadata.get(installation + key) ?? null,
    write: (key, value) => {
      if (value === null) metadata.delete(installation + key);
      else metadata.set(installation + key, value);
    },
    dispose() {},
    lock(work) {
      const next = (locks.get(installation) ?? Promise.resolve()).then(work, work);
      locks.set(installation, next);
      return next;
    },
  };
  const chat = new AlloChat(
    {
      api: server.baseUrl,
      platform: 'web',
      account,
      name: 'Allo Web',
      clientId: '',
      token: async () => (current() === account ? registerFixtureActor(account) : null),
      appAssertion: async () => (current() === account ? harnessAssertion(account) : null),
    },
    device,
  );
  sessions.push(chat);
  return chat;
}
async function start(account: string) {
  const chat = session(account);
  await chat.start();
  await server.ktSettled();
  await waitFor(() => chat.getSnapshot().connected);
  return chat;
}

it('exchanges ciphertext on the current socket, then reopens its vault as the same device', async () => {
  const alice = await start(server.account('alice'));
  const bob = await start(server.account('bob'));
  const first = server.unique('one');
  const id = await alice.send(first, bob.accountId);
  await waitFor(() => bob.getSnapshot().messages.some((message) => message.text === first));
  const next = server.unique('two');
  await bob.reply(next, id);
  await waitFor(() => alice.getSnapshot().messages.some((message) => message.text === next));
  const before = alice.getSnapshot().deviceId;
  const thread = alice.getSnapshot().messages;
  const original = thread.find((message) => message.text === first);
  if (!original) throw new Error('Missing message');
  await alice.react(original, '❤️');
  await waitFor(() => bob.getSnapshot().reactions.length === 1);
  await alice.stop();
  const reopened = await start(alice.accountId);
  expect(reopened.getSnapshot().deviceId).toBe(before);
  expect(await reopened.devices()).toHaveLength(1);
  expect(reopened.getSnapshot().messages.map((message) => message.text)).toEqual([first, next]);
  expect(reopened.getSnapshot().reactions[0]?.key).toBe('❤️');
  const sealed = await secretVaultGet('allo.' + alice.accountId, 'sealed');
  expect(sealed.slice(0, 2)).toEqual([0, 2]);
  expect(Buffer.from(sealed).includes(first)).toBe(false);
  for (const payload of await server.allPayloads()) {
    expect(payload.includes(first)).toBe(false);
    expect(payload.includes(next)).toBe(false);
  }
}, 40_000);

it('keeps a message for a recipient with no devices and delivers it after publication', async () => {
  const sender = await start(server.account('sender'));
  const peer = server.account('later');
  const text = server.unique('queued');
  expect(await sender.send(text, peer)).toBe('pending:' + peer);
  expect(sender.getSnapshot().messages[0]?.pending).toBe(true);
  const recipient = await start(peer);
  await waitFor(() => recipient.getSnapshot().messages.some((message) => message.text === text));
  expect(sender.getSnapshot().conversations).toHaveLength(1);
  expect(sender.getSnapshot().messages.filter((message) => message.pending)).toHaveLength(0);
}, 40_000);

it('retains account separation and will not register with a late token after switching', async () => {
  const owner = server.account('old');
  const other = await start(server.account('other'));
  const old = session(owner, () => other.accountId);
  await expect(old.start()).rejects.toThrow('signed_out');
  expect(old.getSnapshot().messages).toEqual([]);
  expect(await other.devices()).toHaveLength(1);
  expect(metadata.has(owner + '.device')).toBe(false);
});

it('opens sealed files across device boundaries and rejects altered bytes', async () => {
  const sender = await start(server.account('files'));
  const recipient = await start(server.account('reader'));
  const id = await sender.send(server.unique('hello'), recipient.accountId);
  const content = new TextEncoder().encode(server.unique('file'));
  let uploaded = new Uint8Array();
  await sender.attachment(
    id,
    { bytes: content, mime: 'text/plain', name: 'hello.txt' },
    'caption',
    async (bytes) => {
      uploaded = bytes;
      return 'file-id';
    },
  );
  await waitFor(() => recipient.getSnapshot().messages.some((message) => message.attachment));
  const file = recipient.getSnapshot().messages.find((message) => message.attachment)?.attachment;
  if (!file) throw new Error('Missing attachment');
  expect(Buffer.from(uploaded).includes(content)).toBe(false);
  expect(await recipient.openFile(file, uploaded)).toEqual(content);
  uploaded[0] ^= 1;
  await expect(recipient.openFile(file, uploaded)).rejects.toThrow();
}, 40_000);

it('presents verified groups and refreshes names from the engine', async () => {
  const owner = await start(server.account('owner'));
  const member = await start(server.account('member'));
  const group = await owner.createGroup([member.accountId], 'Friends');
  expect(group.group).toBe(true);
  await waitFor(() => member.getSnapshot().conversations.some((row) => row.id === group.id));
  await owner.setGroup(group.id, group.members, 'Renamed');
  await waitFor(() => member.getSnapshot().conversations.some((row) => row.name === 'Renamed'));
  const text = server.unique('group');
  await member.reply(text, group.id);
  await waitFor(() => owner.getSnapshot().messages.some((message) => message.text === text));
}, 40_000);

it('reloads the same installation before a second tab replies under the origin lock', async () => {
  const first = await start(server.account('tabs'));
  const second = await start(first.accountId);
  const peer = await start(server.account('other-tabs'));
  expect(first.getSnapshot().deviceId).toBe(second.getSnapshot().deviceId);
  expect(await second.devices()).toHaveLength(1);
  const one = server.unique('first');
  const two = server.unique('second');
  const id = await first.send(one, peer.accountId);
  await second.reply(two, id);
  await waitFor(() => peer.getSnapshot().messages.some((message) => message.text === two));
  await first.sync();
  expect(first.getSnapshot().messages.map((message) => message.text)).toEqual([one, two]);
  expect(peer.getSnapshot().messages.map((message) => message.text)).toEqual([one, two]);
}, 40_000);

it('joins a conversation started from a second installation and retains subsequent messages', async () => {
  const owner = server.account('history');
  const phone = await start(owner);
  const peer = await start(server.account('history-peer'));
  const before = server.unique('before');
  const id = await peer.send(before, owner);
  await waitFor(() => phone.getSnapshot().messages.some((row) => row.text === before));
  const browser = session(owner, () => owner, owner + '-second');
  await browser.start();
  await server.ktSettled();
  await waitFor(() => browser.getSnapshot().connected);
  expect(browser.getSnapshot().deviceId).not.toBe(phone.getSnapshot().deviceId);
  await waitFor(() => browser.getSnapshot().conversations.some((row) => row.id === id));
  await waitFor(() => browser.getSnapshot().messages.some((row) => row.text === before));
  const text = server.unique('new');
  await browser.reply(text, id);
  await waitFor(() => phone.getSnapshot().messages.some((row) => row.text === text));
  await waitFor(() => peer.getSnapshot().messages.some((message) => message.text === text));
  await browser.removeDevice(phone.getSnapshot().deviceId);
  await server.ktSettled();
  expect((await browser.devices()).map((device) => device.id)).toEqual([
    browser.getSnapshot().deviceId,
  ]);
  await phone.stop();
}, 60_000);

it('never replaces missing sealed history with an empty device or silent re-registration', async () => {
  const account = server.account('missing');
  metadata.set(account + '.device', 'known-device');
  const chat = session(account);
  await expect(chat.start()).rejects.toThrow('state_missing');
  expect(metadata.get(account + '.device')).toBe('known-device');
  expect(chat.getSnapshot().phase).toBe('unavailable');
  expect(await chat.devices()).toHaveLength(0);
  expect((await secretVaultGet('allo.' + account, 'sealed'))[0]).toBe(1);
}, 30_000);

import { setLiveKitConfig, clearLiveKitConfig } from '../../backend/src/config/sfuRuntime';
import { CallRuntime } from '../lib/calls/runtime';
import type { CallMediaAdapter } from '../lib/calls/media';

// Only the microphone, camera and remote room are doubles. Call API, instance
// signatures, membership, sockets, MLS delivery and SFU tickets are real.
function fakeMedia() {
  const marker = server.unique('fixture');
  const keys = new Set<string>();
  let opened = 0,
    closed = 0,
    rooms = 0;
  const media: CallMediaAdapter = {
    async prepare(plan) {
      opened++;
      if (plan.group) expect(plan.relayOnly).toBe(true);
    },
    async createOffer() {
      return { sdp: 'a=fingerprint:sha-256 ' + marker };
    },
    async acceptOffer(offer) {
      expect(offer.sdp).toContain('a=fingerprint:');
      return { sdp: 'a=fingerprint:sha-256 ' + marker };
    },
    async acceptAnswer(answer) {
      expect(answer.sdp).toContain('a=fingerprint:');
    },
    async addCandidates() {},
    onCandidates() {
      return () => {};
    },
    async setMuted() {},
    async setCameraEnabled() {},
    async joinRoom(ticket) {
      expect(ticket.url).toBe('wss://fixture.invalid');
      expect(ticket.room.startsWith('allo_call_')).toBe(true);
      expect(ticket.token.length).toBeGreaterThan(16);
      rooms++;
    },
    async setReceiveKey(id) {
      keys.add(id);
    },
    async close() {
      closed++;
    },
  };
  return {
    media,
    marker,
    keys,
    get opened() {
      return opened;
    },
    get rooms() {
      return rooms;
    },
    get closed() {
      return closed;
    },
  };
}

it('rings, answers and ends a private call through signed routes and sealed events', async () => {
  const alice = await start(server.account('alice'));
  const bob = await start(server.account('bob'));
  const id = await alice.send(server.unique('hi'), bob.accountId);
  await waitFor(() => bob.getSnapshot().messages.length === 1);
  const first = fakeMedia(),
    second = fakeMedia();
  const caller = new CallRuntime(alice, first.media),
    receiver = new CallRuntime(bob, second.media);
  try {
    await caller.start(id, 'video');
    await waitFor(() => receiver.current()?.phase === 'ringing');
    expect(second.opened).toBe(0);
    await receiver.answer();
    await waitFor(
      () => caller.current()?.phase === 'active' && receiver.current()?.phase === 'active',
    );
    expect(second.opened).toBe(1);
    await caller.service.setMuted(true);
    expect(caller.current()?.muted).toBe(true);
    await receiver.end();
    await waitFor(() => caller.current()?.phase === 'ended');
    await waitFor(() =>
      alice.getSnapshot().messages.some((item) => item.call?.outcome === 'answered'),
    );
    expect(first.closed).toBe(1);
    expect(second.closed).toBe(1);
    expect(alice.getSnapshot().messages.some((item) => item.text.includes('fingerprint'))).toBe(
      false,
    );
    for (const data of await server.allPayloads()) {
      expect(data.includes(first.marker) || data.includes(second.marker)).toBe(false);
    }
  } finally {
    caller.stop();
    receiver.stop();
  }
}, 40_000);

it('uses active group tickets for the origin and joined seats and closes on an epoch change', async () => {
  const owner = await start(server.account('owner'));
  const bob = await start(server.account('bob'));
  const ana = await start(server.account('ana'));
  const group = await owner.createGroup([bob.accountId, ana.accountId], 'Friends');
  await waitFor(() =>
    [bob, ana].every((chat) =>
      chat.getSnapshot().conversations.some((item) => item.id === group.id),
    ),
  );
  const origin = fakeMedia(),
    first = fakeMedia(),
    second = fakeMedia();
  const caller = new CallRuntime(owner, origin.media),
    receiver = new CallRuntime(bob, first.media),
    other = new CallRuntime(ana, second.media);
  setLiveKitConfig({
    url: 'wss://fixture.invalid',
    apiKey: crypto.randomUUID(),
    apiSecret: crypto.randomUUID(),
    ttlSeconds: 300,
  });
  try {
    await caller.start(group.id, 'voice');
    await waitFor(
      () => receiver.current()?.phase === 'ringing' && other.current()?.phase === 'ringing',
    );
    expect(origin.rooms).toBe(0);
    expect(first.rooms).toBe(0);
    await receiver.answer();
    await waitFor(
      () => caller.current()?.phase === 'active' && receiver.current()?.phase === 'active',
    );
    expect(origin.rooms).toBe(1);
    expect(first.rooms).toBe(1);
    expect(second.rooms).toBe(0);
    await other.answer();
    await waitFor(() => other.current()?.phase === 'active');
    await waitFor(() => first.keys.size === 2 && second.keys.size === 2 && origin.keys.size === 2);
    expect(second.rooms).toBe(1);
    await owner.setGroup(group.id, group.members, 'Updated');
    await waitFor(() => caller.current()?.phase === 'ended');
    expect(origin.closed).toBe(1);
  } finally {
    caller.stop();
    receiver.stop();
    other.stop();
    clearLiveKitConfig();
  }
}, 45_000);

it('does not activate or log a second call when another tab of the same installation answers', async () => {
  const alice = await start(server.account('alice'));
  const bob = await start(server.account('bob'));
  const id = await alice.send(server.unique('chat'), bob.accountId);
  await waitFor(() => bob.getSnapshot().messages.length === 1);
  const other = await start(bob.accountId);
  expect(bob.getSnapshot().deviceId).toBe(other.getSnapshot().deviceId);
  const source = fakeMedia(),
    accepted = fakeMedia(),
    idle = fakeMedia();
  const caller = new CallRuntime(alice, source.media),
    winner = new CallRuntime(bob, accepted.media),
    loser = new CallRuntime(other, idle.media);
  try {
    await caller.start(id, 'voice');
    await waitFor(
      () => winner.current()?.phase === 'ringing' || loser.current()?.phase === 'ringing',
    );
    const [owner, background] = winner.current() ? [winner, loser] : [loser, winner];
    expect(background.current()).toBe(null);
    await expect(background.start(id, 'voice')).rejects.toThrow('call_in_another_tab');
    await owner.answer();
    await waitFor(
      () => owner.current()?.phase === 'active' && caller.current()?.phase === 'active',
    );
    expect(accepted.opened + idle.opened).toBe(1);
    expect(background.current()).toBe(null);
    expect(other.getSnapshot().messages.filter((item) => item.call)).toHaveLength(0);
    const marker = metadata.get(bob.accountId + '.callTab') ?? '';
    expect(marker).toMatch(/^[a-zA-Z0-9_-]{16}\.\d+$/);
    await owner.end();
    expect(metadata.has(bob.accountId + '.callTab')).toBe(false);
  } finally {
    caller.stop();
    winner.stop();
    loser.stop();
  }
}, 35_000);

it('stops both sides on microphone denial and never persists an offer', async () => {
  const alice = await start(server.account('alice'));
  const bob = await start(server.account('bob'));
  const id = await alice.send(server.unique('chat'), bob.accountId);
  await waitFor(() => bob.getSnapshot().messages.length === 1);
  const source = fakeMedia(),
    recipient = fakeMedia();
  recipient.media.prepare = async () => {
    throw new Error('fixture_declined_permission');
  };
  const caller = new CallRuntime(alice, source.media),
    receiver = new CallRuntime(bob, recipient.media);
  try {
    await caller.start(id, 'voice');
    await waitFor(() => receiver.current()?.phase === 'ringing');
    await receiver.answer().catch(() => undefined);
    await waitFor(
      () => caller.current()?.phase === 'ended' && receiver.current()?.phase === 'ended',
    );
    expect(source.closed).toBe(1);
    expect(recipient.closed).toBe(1);
    expect(caller.current()?.endReason).toBe('failed');
    expect(JSON.stringify(bob.getSnapshot().messages)).not.toContain(source.marker);
  } finally {
    caller.stop();
    receiver.stop();
  }
}, 35_000);

it('declines without capture, restores the log and releases outgoing media immediately on account exit', async () => {
  const alice = await start(server.account('alice'));
  const bob = await start(server.account('bob'));
  const id = await alice.send(server.unique('chat'), bob.accountId);
  await waitFor(() => bob.getSnapshot().messages.length === 1);
  const source = fakeMedia(),
    recipient = fakeMedia();
  const caller = new CallRuntime(alice, source.media),
    receiver = new CallRuntime(bob, recipient.media);
  try {
    await caller.start(id, 'video');
    await waitFor(() => receiver.current()?.phase === 'ringing');
    await receiver.end();
    await waitFor(() => caller.current()?.phase === 'ended');
    expect(recipient.opened).toBe(0);
    expect(recipient.closed).toBe(1);
    expect(source.closed).toBe(1);
    const log = bob.getSnapshot().messages.find((item) => item.call);
    expect(log?.call?.outcome).toBe('declined');
    await caller.start(id, 'voice');
    await waitFor(() => receiver.current()?.phase === 'ringing');
    const stop = alice.stop();
    expect(source.closed).toBe(2);
    await stop;
    await receiver.end();
    await bob.stop();
    const restored = await start(bob.accountId);
    expect(restored.getSnapshot().messages.find((item) => item.id === log?.id)?.call).toEqual(
      log?.call,
    );
    expect(JSON.stringify(restored.getSnapshot().messages)).not.toContain('fingerprint');
  } finally {
    caller.stop();
    receiver.stop();
  }
}, 40_000);
