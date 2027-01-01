import {
  callIncomingEventSchema,
  callLogMessageSchema,
  callMessageSchema,
} from '@allo/shared-types';
import type { CallDeviceEvent, CallMessage, CallLog } from '../calls/events';
import { randomBytes } from './random';
import { sealFile, openFile, validFile, type FileSource } from './files';
// One session on one installation. Allo's published Rust engine builds and
// verifies every signed request, proof, commit, message and history chunk.
// This host performs the same HTTP and Socket.IO flows exercised by the
// server's integration/device.ts, retaining the app's existing record format.
import { io, type Socket } from 'socket.io-client';
import { fromByteArray } from 'base64-js';
import type {
  ConversationSummary as Summary,
  SyncDelivery as Delivery,
  SubmitEventRequestInput as Submit,
  ListDevicesResponse,
  RegisterDeviceResponse,
} from '@allo/shared-types';
import { Engine, EngineError, type Installation } from './engine';
import { ChatApi, StepError, type ChatHost, type Method } from './http';
import {
  readRecord,
  serializeRecord,
  fromSummary,
  conversation,
  pendingId,
  remember,
  rememberReaction,
  type ChatRecord,
  type Conversation as Held,
  type Message,
  type Attachment,
} from './record';

const KT_AUDIT_STEP = 1000;
const KEY_PACKAGE_TARGET = 20;
const KEY_PACKAGE_LOW = 8;
const WAITING_MAX = 200;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const nonce = () => fromByteArray(randomBytes(12)).replaceAll('+', '-').replaceAll('/', '_');
type Leaf = { accountId: string; instanceId: string; leafIndex: number };
interface Opened {
  kind: string;
  groupId?: string;
  unverified?: string[];
  message?: Record<string, unknown> | null;
  sender?: Leaf | null;
  added?: Leaf[];
  control?: Record<string, unknown>;
  removedSelf?: boolean;
}
type Prepared = { groupId: string; request: Record<string, unknown>; groupInfo: string | null };
type DeviceList = { epoch: number; devices: { id: string }[] };
export interface Snapshot {
  phase: 'starting' | 'ready' | 'unavailable' | 'revoked';
  deviceId: string;
  connected: boolean;
  conversations: Held[];
  messages: Message[];
  reactions: ChatRecord['reactions'];
  issue?: string;
}
export const initialSnapshot: Snapshot = {
  phase: 'starting',
  deviceId: '',
  connected: false,
  conversations: [],
  messages: [],
  reactions: [],
};

export class AlloChat {
  private readonly callListeners = new Set<(event: CallDeviceEvent) => void>();
  private watching?: { conversationId: string; epoch: number };
  private readonly callTab = nonce();
  private reread?: ReturnType<typeof setTimeout>;
  private readonly engine: Engine;
  private readonly api: ChatApi;
  private socket: Socket | null = null;
  private generation: string | null = null;
  private record = readRecord('');
  private deviceId = '';
  private stopped = false;
  private starting?: Promise<void>;
  private sequence: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private snapshot = initialSnapshot;
  readonly accountId: string;

  constructor(
    private readonly host: ChatHost,
    private readonly installation: Installation,
  ) {
    this.accountId = host.account;
    this.engine = new Engine(installation.request);
    this.api = new ChatApi(host, this.engine, () => this.forget());
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = () => this.snapshot;

  private publish(patch: Partial<Snapshot> = {}) {
    if (this.stopped) return;
    this.snapshot = {
      ...this.snapshot,
      deviceId: this.deviceId,
      connected: Boolean(this.socket?.connected),
      conversations: this.record.conversations
        .map((row) => ({ ...row }))
        .sort((a, b) => b.lastAt - a.lastAt),
      messages: this.record.messages.map((message) => ({ ...message })),
      reactions: this.record.reactions.slice(),
      ...patch,
    };
    for (const listener of this.listeners) listener();
  }
  private report(step: string, error: unknown) {
    if (this.stopped || this.snapshot.phase === 'revoked') return;
    const code =
      error instanceof EngineError || error instanceof StepError ? error.code : 'unavailable';
    console.warn('Allo', step, code);
    this.publish({ issue: code });
  }

  // Another tab can advance the engine. Always reload it under the same
  // origin-wide lock before deriving a signature or modifying the record.
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.sequence.then(() =>
      this.installation.lock(async () => {
        if (this.stopped || this.snapshot.phase === 'revoked') throw new Error('device_closed');
        if (this.deviceId && this.generation !== this.installation.read('.generation')) {
          await this.restore();
          if (!this.deviceId) throw new Error('device_changed');
        }
        return work();
      }),
    );
    this.sequence = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  private background(step: string, work: () => Promise<void>) {
    void this.exclusive(work).catch((error) => this.report(step, error));
  }
  async stop() {
    clearTimeout(this.reread);
    this.unwatchConversation();
    this.broadcastCall({ kind: 'closed' });
    this.callListeners.clear();
    this.stopped = true;
    this.socket?.disconnect();
    this.listeners.clear();
    await this.sequence;
    try {
      await this.engine.close();
    } finally {
      this.installation.dispose();
      this.record = readRecord('');
      this.snapshot = initialSnapshot;
    }
  }

  start() {
    if (!this.starting) {
      this.starting = this.exclusive(async () => {
        this.publish({ phase: 'starting', issue: undefined });
        await this.api.token();
        await this.restore();
        if (!this.deviceId) await this.register();
        await this.topUpNow();
        await this.checkOwnHistoryNow();
        await this.syncNow();
        await this.joinMissingNow();
        await this.deliverPendingNow();
        this.publish({ phase: 'ready' });
        if (!this.stopped) this.listen();
      }).catch((error) => {
        this.starting = undefined;
        if (this.snapshot.phase !== 'revoked') this.publish({ phase: 'unavailable' });
        this.report('start', error);
        throw error;
      });
    }
    return this.starting;
  }
  private async restore() {
    const legacy = this.installation.read('');
    const known = this.installation.read('.device');
    const reopened = await this.engine.open(
      this.accountId,
      legacy ? JSON.parse(legacy).sealed : undefined,
    );
    if (!reopened && known) throw new Error('state_missing');
    if (reopened && legacy) this.installation.write('', null);
    this.record = readRecord(await this.engine.call<string>('appData'));
    await this.observeCallEpoch();
    this.deviceId = '';
    if (reopened) {
      try {
        const signed = await this.engine.call<Record<string, string>>('signRequest', {
          method: 'GET',
          target: '/',
          timestampMs: 0,
        });
        this.deviceId = signed['X-Allo-Instance'];
      } catch (error) {
        if (known || !(error instanceof EngineError) || error.code !== 'no_identity') throw error;
      }
    }
    if (this.deviceId) this.installation.write('.device', this.deviceId);
    this.generation = this.installation.read('.generation');
    this.publish();
  }
  private async register() {
    const assertion = await this.host.appAssertion();
    if (!assertion && this.host.platform !== 'android') throw new Error('no_app_assertion');
    const keys = await this.engine.call<{ signingPublicKey: string; transferPublicKey: string }>(
      'prepareDevice',
    );
    await this.save();
    const answer = await this.api.plain<RegisterDeviceResponse>(
      'POST',
      '/v1/devices',
      {
        platform: this.host.platform,
        displayName: this.host.name,
        ...keys,
        ...(!assertion ? { clientId: this.host.clientId } : {}),
      },
      assertion ? { 'X-Oxy-App-Assertion': assertion } : {},
    );
    await this.engine.call('createIdentity', {
      accountId: this.accountId,
      instanceId: answer.device.id,
    });
    this.deviceId = answer.device.id;
    await this.save();
    this.installation.write('.device', this.deviceId);
  }
  // One MLS cursor is shared by tabs of the same installation. Reserve
  // delivery for the tab handling a call so an idle tab cannot consume its
  // one-time offer. Only a random tab label and a short expiry live outside
  // the vault. A crash leaves no permanent lock or signalling material.
  private callElsewhere() {
    if (this.host.platform !== 'web') return false;
    const [owner, until] = this.installation.read('.callTab')?.split('.') ?? [];
    const remaining = Number(until) - Date.now();
    return owner !== this.callTab && remaining > 0 && remaining <= 30_000;
  }
  // Called only inside the installation's existing origin-wide lock.
  private reserveCall() {
    if (this.host.platform !== 'web') return true;
    if (this.callElsewhere()) return false;
    this.installation.write('.callTab', `${this.callTab}.${Date.now() + 30_000}`);
    return true;
  }
  subscribeCalls(listener: (event: CallDeviceEvent) => void) {
    this.callListeners.add(listener);
    return () => {
      this.callListeners.delete(listener);
    };
  }
  private broadcastCall(event: CallDeviceEvent) {
    if (this.stopped) return;
    for (const listener of this.callListeners) listener(event);
  }
  private callRoom(id: string) {
    const row = this.held(id);
    if (!row?.groupId || row.channelId || row.request || row.peerLeft)
      throw new Error('call_unavailable');
    return row;
  }
  private async observeCallEpoch() {
    const active = this.watching;
    if (!active) return;
    const row = this.held(active.conversationId);
    const epoch = row?.groupId
      ? await this.engine.call<number>('epoch', { groupId: row.groupId }).catch(() => null)
      : null;
    if (active === this.watching && active.epoch !== epoch) {
      this.watching = undefined;
      this.broadcastCall({ kind: 'membership', conversationId: active.conversationId });
    }
  }
  watchConversation(id: string) {
    return this.exclusive(async () => {
      const room = this.callRoom(id);
      if (!this.reserveCall()) throw new Error('call_in_another_tab');
      const epoch = await this.engine.call<number>('epoch', { groupId: room.groupId });
      this.watching = { conversationId: id, epoch };
      return epoch;
    });
  }
  unwatchConversation() {
    this.watching = undefined;
    if (
      this.host.platform === 'web' &&
      this.installation.read('.callTab')?.startsWith(this.callTab + '.')
    )
      this.installation.write('.callTab', null);
  }
  callEndpoint(method: 'GET' | 'POST', path: string, body?: unknown) {
    if (
      !/^\/v1\/calls(?:\/[a-zA-Z0-9_-]{8,64}(?:\/(?:answer|decline|end|ice|token))?)?$/.test(path)
    )
      throw new Error('invalid_call');
    return this.exclusive(() => {
      if (this.watching && !this.reserveCall()) throw new Error('call_in_another_tab');
      return this.signed<unknown>(method, path, body);
    });
  }
  postCall(id: string, message: CallMessage | CallLog) {
    return this.exclusive(async () => {
      const room = this.callRoom(id);
      const body =
        message.t === 'call'
          ? callMessageSchema.parse(message)
          : callLogMessageSchema.parse(message);
      if (body.t === 'call' && this.watching?.conversationId !== id) throw new Error('call_closed');
      const event = await this.postSealed(JSON.stringify(body), room);
      if (body.t === 'call_log') {
        remember(
          this.record,
          {
            id: event,
            sender: this.accountId,
            at: Date.now(),
            pending: false,
            conversationId: id,
            text: '',
            call: body,
          },
          false,
        );
        await this.save();
      }
    });
  }
  private async save() {
    await this.observeCallEpoch();
    await this.engine.call('setAppData', { data: serializeRecord(this.record) });
    await this.engine.save();
    this.generation = nonce();
    this.installation.write('.generation', this.generation);
    this.publish();
  }
  private async forget() {
    clearTimeout(this.reread);
    this.unwatchConversation();
    this.broadcastCall({ kind: 'closed' });
    this.socket?.disconnect();
    await this.engine.forget();
    this.installation.write('.device', null);
    this.installation.write('.generation', null);
    this.installation.write('', null);
    this.record = readRecord('');
    this.deviceId = '';
    this.publish({ phase: 'revoked' });
  }
  async devices() {
    const { devices } = await this.api.plain<ListDevicesResponse>('GET', '/v1/devices');
    return devices
      .filter((device) => device.status === 'active')
      .sort(
        (a, b) =>
          Number(b.id === this.deviceId) - Number(a.id === this.deviceId) ||
          (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''),
      );
  }
  async removeDevice(id: string) {
    return this.exclusive(async () => {
      await this.api.plain('DELETE', '/v1/devices/' + encodeURIComponent(id));
      if (id === this.deviceId) await this.forget();
    });
  }
  push(token?: string) {
    return this.exclusive(() =>
      this.signed(
        token ? 'PUT' : 'DELETE',
        '/v1/devices/me/push',
        token ? { service: 'fcm', token } : undefined,
      ),
    );
  }
  private signed<T>(
    method: Method,
    target: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    return this.api.signed<T>(method, target, body, headers);
  }
  private plain(method: Method, target: string) {
    return this.api.plain<Record<string, unknown>>(method, target);
  }
  private async topUpNow(): Promise<void> {
    const stock = (await this.signed<{ available: number }>('GET', '/v1/key-packages')).available;
    if (stock >= KEY_PACKAGE_LOW) return;
    const upload = await this.engine.call('keyPackageUpload', {
      count: KEY_PACKAGE_TARGET - stock,
    });
    await this.save();
    await this.signed('PUT', '/v1/key-packages', upload);
  }

  // --- Key Transparency ---------------------------------------------------------------------------

  private async trustEpoch(): Promise<void> {
    const answer = await this.plain('GET', '/v1/kt/epoch');
    // A newly started log has not published its first signed epoch. The
    // server only provides audit proofs between positive epochs.
    if (answer.epoch === 0) throw new StepError('not_published', 503);
    try {
      await this.engine.call('ktTrustEpoch', answer);
    } catch (error) {
      await this.auditAfter(error);
      await this.engine.call('ktTrustEpoch', answer);
    }
  }

  /** After `kt_behind`: the log's append-only proof from the trusted head to the epoch wanted. */
  private async auditAfter(error: unknown): Promise<void> {
    if (!(error instanceof EngineError) || error.code !== 'kt_behind') throw error;
    let head = error.head ?? 0;
    const to = error.wanted ?? 0;
    while (head < to) {
      const step = Math.min(to, head + KT_AUDIT_STEP);
      const answer = await this.plain('GET', `/v1/kt/audit?from=${head}&to=${step}`);
      const reached = await this.engine.call<number>('ktAudit', answer);
      if (reached <= head) throw new Error('kt_audit_stalled');
      head = reached;
    }
  }

  /** `account`'s device list, verified; null when the log lists no device for it. */
  async lookUp(account: string): Promise<{ epoch: number; devices: { id: string }[] } | null> {
    let answer: unknown;
    try {
      answer = await this.plain('GET', `/v1/kt/lookup/${encodeURIComponent(account)}`);
    } catch (error) {
      if (error instanceof StepError && error.code === 'not_found') return null;
      throw error;
    }
    type Accepted = { list: { epoch: number; devices: { id: string }[] } };
    let accepted: Accepted;
    try {
      accepted = await this.engine.call<Accepted>('ktAcceptLookup', {
        ...(answer as object),
        account,
      });
    } catch (error) {
      await this.auditAfter(error);
      accepted = await this.engine.call<Accepted>('ktAcceptLookup', {
        ...(answer as object),
        account,
      });
    }
    return accepted.list;
  }

  /** Self-monitoring: this account's history proof, verified at start and on `kt.epoch`. */
  async checkOwnHistory(): Promise<void> {
    await this.exclusive(() => this.checkOwnHistoryNow());
  }

  private async checkOwnHistoryNow(): Promise<void> {
    try {
      await this.trustEpoch();
      const answer = await this.plain(
        'GET',
        `/v1/kt/history/${encodeURIComponent(this.accountId)}`,
      );
      const fields = { ...answer, account: this.accountId };
      try {
        await this.engine.call('ktAcceptHistory', fields);
      } catch (error) {
        await this.auditAfter(error);
        await this.engine.call('ktAcceptHistory', fields);
      }
      await this.save();
      this.publish({ issue: undefined });
    } catch (error) {
      if (error instanceof StepError && ['not_found', 'not_published'].includes(error.code)) return;
      if (
        error instanceof EngineError &&
        (error.code === 'decrypt' || error.code === 'invalid_state')
      )
        this.report('history', error);
      else this.report('check', error);
    }
  }

  /** The verified device list the engine holds for `account`. */
  async verifiedDevices(account: string): Promise<{ id: string }[]> {
    const list = await this.engine.call<{ devices: { id: string }[] } | null>('verifiedDevices', {
      account,
    });
    return list?.devices ?? [];
  }
  private held(id: string) {
    return this.record.conversations.find((row) => row.id === id);
  }
  private heldWith(peer: string) {
    return this.record.conversations.find((row) => row.peer === peer && row.groupId);
  }
  private async keep(row: Held) {
    const channel = await this.engine.call<{ channelId: string } | null>('channelInfo', {
      groupId: row.groupId,
    });
    if (channel) row.channelId = channel.channelId;
    await this.refreshRoster(row);
    const waiting = this.held(pendingId(row.peer));
    if (waiting && row.peer) {
      this.record.conversations = this.record.conversations.filter(
        (item) => item.id !== waiting.id,
      );
      for (const message of this.record.messages)
        if (message.conversationId === waiting.id) message.conversationId = row.id;
      row.lastAt = Math.max(row.lastAt, waiting.lastAt);
    }
    if (!this.held(row.id)) this.record.conversations.push(row);
  }
  private async refreshRoster(row: Held) {
    const roster = await this.engine.call<{
      admins: string[];
      accounts: string[];
      name: string;
    } | null>('groupMembers', { groupId: row.groupId });
    if (roster) {
      row.group = true;
      row.members = roster.accounts;
      row.admins = roster.admins;
      row.name = roster.name;
    }
  }

  async markRead(id: string, unread = false) {
    return this.exclusive(async () => {
      const held = this.held(id);
      if (held && Boolean(held.unread) !== unread) {
        held.unread = unread ? 1 : 0;
        await this.save();
      }
    });
  }
  async accept(id: string) {
    return this.exclusive(async () => {
      const held = this.held(id);
      if (!held?.request) return;
      await this.signed('POST', '/v1/conversations/' + encodeURIComponent(id) + '/accept');
      held.request = false;
      await this.save();
    });
  }
  async leave(id: string) {
    return this.exclusive(async () => {
      const held = this.held(id);
      if (!held) return;
      await this.signed('POST', '/v1/conversations/' + encodeURIComponent(id) + '/leave');
      await this.engine.call('deleteGroup', { groupId: held.groupId });
      this.record.conversations = this.record.conversations.filter((row) => row.id !== id);
      this.record.messages = this.record.messages.filter((row) => row.conversationId !== id);
      this.record.reactions = this.record.reactions.filter((row) => row.conversationId !== id);
      this.record.waiting = this.record.waiting.filter((row) => row.conversationId !== id);
      await this.save();
    });
  }
  async send(text: string, peer: string) {
    return this.exclusive(async () => {
      if (!text.trim() || !/^[a-zA-Z0-9_-]+$/.test(peer)) throw new Error('invalid_target');
      await this.trustEpoch();
      const theirs = await this.lookUp(peer);
      const existing = await this.existingConversation(peer);
      if (!existing && !theirs?.devices.length) return this.queue(text, peer);
      if (this.waitingFor(peer).length) {
        await this.deliver(peer);
        if (this.waitingFor(peer).length) return this.queue(text, peer);
      }
      const held = this.heldWith(peer) ?? existing ?? (await this.create(peer));
      await this.bringBack(held);
      await this.post(text, held);
      return held.id;
    });
  }
  async reply(text: string, id: string) {
    return this.exclusive(async () => {
      const held = this.held(id);
      if (!held?.groupId || !text.trim()) throw new Error('invalid_target');
      await this.bringBack(held);
      return this.post(text, held);
    });
  }
  private async existingConversation(peer: string) {
    const existing = this.heldWith(peer);
    if (existing) return existing;
    const { conversations } = await this.signed<{ conversations: Summary[] }>(
      'GET',
      '/v1/conversations',
    );
    const row = conversations.find(
      (item) => item.kind === 'dm' && fromSummary(item, this.accountId).peer === peer,
    );
    return row ? this.join(fromSummary(row, this.accountId)) : null;
  }

  private async claim(accounts: string[]) {
    const instances = new Set<string>();
    for (const account of new Set(accounts)) {
      await this.lookUp(account);
      for (const device of await this.verifiedDevices(account))
        if (device.id !== this.deviceId) instances.add(device.id);
    }
    if (!instances.size) return [];
    const { keyPackages } = await this.signed<{ keyPackages: unknown[] }>(
      'POST',
      '/v1/key-packages/claim',
      { instanceIds: [...instances] },
    );
    return keyPackages;
  }
  private async create(peer: string) {
    const claimed = await this.claim([peer, this.accountId]);
    const prepared = await this.engine.call<Prepared>('prepareDirect', { peer, claimed });
    return this.createPrepared(prepared);
  }
  private async createPrepared(
    prepared: Prepared,
    extra: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    await this.save();
    let created: { conversation: Summary; created: boolean };
    try {
      created = await this.signed(
        'POST',
        '/v1/conversations',
        { ...prepared.request, ...extra },
        headers,
      );
    } catch (error) {
      await this.engine.call('deleteGroup', { groupId: prepared.groupId });
      await this.save();
      throw error;
    }
    const row = fromSummary(created.conversation, this.accountId);
    if (created.created === false) {
      await this.engine.call('deleteGroup', { groupId: prepared.groupId });
      if (this.held(row.id)) return row;
      return this.join(row);
    }
    if (row.groupId !== prepared.groupId) throw new Error('invalid_group');
    if (prepared.request.initialCommit)
      await this.engine.call('mergePending', { groupId: row.groupId });
    await this.keep(row);
    await this.save();
    if (prepared.groupInfo) {
      const target = '/v1/conversations/' + encodeURIComponent(row.id) + '/group-info';
      const body = { epoch: 0, data: prepared.groupInfo };
      try {
        await this.signed('PUT', target, body);
      } catch {
        await this.signed('PUT', target, body);
      }
    }
    return row;
  }
  async createGroup(accounts: string[], name: string) {
    return this.exclusive(() => this.createGroupNow(accounts, name));
  }
  private async createGroupNow(
    accounts: string[],
    name: string,
    extra?: Record<string, unknown>,
    headers?: Record<string, string>,
  ) {
    const others = [...new Set(accounts.filter((id) => id && id !== this.accountId))];
    if (!others.length) throw new Error('missing_members');
    await this.trustEpoch();
    const claimed = await this.claim([...others, this.accountId]);
    const prepared = await this.engine.call<Prepared>('prepareGroup', {
      accounts: others,
      name,
      claimed,
    });
    return this.createPrepared(prepared, extra, headers);
  }
  async setGroup(id: string, accounts: string[], name?: string) {
    return this.exclusive(() => this.setGroupNow(id, accounts, name));
  }
  private async setGroupNow(id: string, accounts: string[], name?: string) {
    const row = this.held(id);
    if (!row?.group) throw new Error('missing_group');
    const list = [...new Set([...accounts, this.accountId])];
    await this.trustEpoch();
    const claimed = await this.claim(list.filter((account) => !row.members.includes(account)));
    const { event } = await this.engine.call<{ event: Submit | null }>('groupRoster', {
      groupId: row.groupId,
      accounts: list,
      name,
      claimed,
    });
    if (event) await this.postCommit(row, event);
    await this.refreshRoster(row);
    await this.save();
  }
  /** Joins a conversation this device holds no leaf in, by external commit from its stored GroupInfo. */
  private async join(conversation: Held): Promise<Held> {
    const stored = await this.signed<{ groupInfo: { data: string } | null }>(
      'GET',
      `/v1/conversations/${conversation.id}/group-info`,
    );
    if (!stored.groupInfo) throw new StepError('group_info_missing', 200);
    type Join = { groupId: string; event: Submit };
    let join: Join;
    try {
      join = await this.engine.call<Join>('joinGroup', { groupInfo: stored.groupInfo.data });
    } catch (error) {
      if (!(error instanceof EngineError) || error.code !== 'unverified') throw error;
      for (const account of error.accounts) await this.lookUp(account);
      join = await this.engine.call<Join>('joinGroup', { groupInfo: stored.groupInfo.data });
    }
    if (join.groupId !== conversation.groupId) throw new Error('invalid_group');
    await this.save();
    try {
      await this.signed('POST', `/v1/conversations/${conversation.id}/events`, join.event);
    } catch (error) {
      await this.engine
        .call('clearPending', { groupId: join.groupId })
        .catch((error) => this.report('clearPending', error));
      throw error;
    }
    await this.engine.call('mergePending', { groupId: join.groupId });
    await this.keep(conversation);
    await this.save();
    return conversation;
  }

  /**
   * `bringBack`: a 1:1 conversation whose other person holds no leaf (they left, or none of their devices is in it) gets
   * their verified devices added (`addDevices`, a member commit with its Welcome) before this device seals into it.
   */
  private async bringBack(conversation: Held): Promise<void> {
    if (!conversation.peer || conversation.channelId) return;
    const members = await this.engine.call<{ accountId: string }[]>('members', {
      groupId: conversation.groupId,
    });
    if (members.some((m) => m.accountId === conversation.peer)) {
      if (!conversation.peerLeft) return;
      if (!(await this.removeRevokedNow(conversation, true, [conversation.peer])))
        throw new Error('peer_left');
    }
    const answer = await this.signed<{ conversation: Summary }>('POST', '/v1/conversations', {
      kind: 'dm',
      mlsGroupId: fromByteArray(randomBytes(32)),
      memberAccountIds: [conversation.peer],
      idempotencyKey: `back:${nonce()}`,
    });
    if (answer.conversation.id !== conversation.id) throw new Error('invalid_answer');
    const theirs = await this.lookUp(conversation.peer);
    conversation.peerLeft = false;
    if (!theirs?.devices.length) return;
    const claim = await this.signed<{ keyPackages: unknown[] }>('POST', '/v1/key-packages/claim', {
      instanceIds: theirs.devices.map((d) => d.id),
    });
    const added = await this.engine.call<{ event: Submit | null }>('addDevices', {
      groupId: conversation.groupId,
      claimed: claim.keyPackages,
    });
    if (!added.event) return;
    await this.postCommit(conversation, added.event);
  }

  /** Posts a pending commit: merged when Allo took it, cleared when it did not. */
  private async postCommit(
    conversation: Held,
    event: Submit,
  ): Promise<{ event: { id: string; seq: number } }> {
    await this.save();
    let answer: { event: { id: string; seq: number } };
    try {
      answer = await this.signed('POST', `/v1/conversations/${conversation.id}/events`, event);
    } catch (error) {
      await this.engine
        .call('clearPending', { groupId: conversation.groupId })
        .catch((error) => this.report('clearPending', error));
      throw error;
    }
    await this.engine.call('mergePending', { groupId: conversation.groupId });
    await this.save();
    return answer;
  }

  /** Seals one text message and posts it: the event id. */
  private async post(text: string, conversation: Held): Promise<string> {
    const body = JSON.stringify({ v: 1, t: 'text', body: text });
    const id = await this.postSealed(body, conversation);
    remember(
      this.record,
      {
        id,
        conversationId: conversation.id,
        sender: this.accountId,
        at: Date.now(),
        pending: false,
        text,
      },
      false,
    );
    await this.save();
    return id;
  }

  /** Seals one app message (`body`, its JSON) and posts it, looking up any account the engine cannot vouch for once. */
  private async postSealed(body: string, conversation: Held): Promise<string> {
    let event: Submit;
    try {
      event = await this.engine.call<Submit>('seal', { groupId: conversation.groupId, text: body });
    } catch (error) {
      if (!(error instanceof EngineError) || error.code !== 'unverified') throw error;
      for (const account of error.accounts) await this.lookUp(account);
      try {
        event = await this.engine.call<Submit>('seal', {
          groupId: conversation.groupId,
          text: body,
        });
      } catch (still) {
        // A device the log no longer lists is in the group: this device removes it before sealing.
        if (
          !(still instanceof EngineError) ||
          still.code !== 'unverified' ||
          !(await this.removeRevokedNow(conversation, true))
        )
          throw still;
        event = await this.engine.call<Submit>('seal', {
          groupId: conversation.groupId,
          text: body,
        });
      }
    }
    await this.save();
    const answer = await this.signed<{ event: { id: string } }>(
      'POST',
      `/v1/conversations/${conversation.id}/events`,
      event,
    );
    return answer.event.id;
  }
  async react(message: Message, key: string) {
    return this.exclusive(async () => {
      const held = this.held(message.conversationId);
      if (!held || message.pending) throw new Error('invalid_message');
      const mine = this.record.reactions.find(
        (mark) => mark.messageId === message.id && mark.account === this.accountId,
      );
      const body = {
        v: 1,
        t: 'reaction',
        target: { kind: 'event', id: message.id },
        key,
        op: mine?.key === key ? 'remove' : 'add',
      };
      await this.postSealed(JSON.stringify(body), held);
      rememberReaction(this.record, held.id, body, this.accountId);
      await this.save();
    });
  }
  private async queue(text: string, person: string) {
    await this.signed('POST', '/v1/pending-chats', { recipient: person });
    const id = this.heldWith(person)?.id ?? pendingId(person);
    if (!this.held(id)) this.record.conversations.push(conversation(id, '', person));
    remember(
      this.record,
      {
        id: 'queued:' + nonce(),
        conversationId: id,
        sender: this.accountId,
        text,
        pending: true,
        at: Date.now(),
      },
      false,
    );
    await this.save();
    return id;
  }
  private waitingFor(person: string) {
    const id = this.heldWith(person)?.id ?? pendingId(person);
    return this.record.messages.filter(
      (row) => row.conversationId === id && row.pending && row.id.startsWith('queued:'),
    );
  }
  private async deliverPendingNow() {
    const people = this.record.conversations
      .filter((row) => row.peer && this.waitingFor(row.peer).length)
      .map((row) => row.peer);
    if (!people.length) return;
    const { ready } = await this.signed<{ ready: string[] }>('GET', '/v1/pending-chats/ready');
    for (const person of people)
      if (ready.includes(person) || this.heldWith(person)) await this.deliver(person);
  }
  private async deliver(person: string) {
    try {
      await this.trustEpoch();
      const theirs = await this.lookUp(person);
      const existing = await this.existingConversation(person);
      if (!existing && !theirs?.devices.length) return;
      const row = existing ?? (await this.create(person));
      await this.bringBack(row);
      for (const item of this.waitingFor(person)) {
        await this.post(item.text, row);
        this.record.messages = this.record.messages.filter((message) => message.id !== item.id);
        await this.save();
      }
      await this.signed('DELETE', '/v1/pending-chats/' + encodeURIComponent(person));
    } catch (error) {
      this.report('delivery', error);
    }
  }
  /** `revoked`: once the log no longer lists the removed device (`ktEpoch` or later), the elector commits its Remove. */
  private async revoked(conversation: Held, account: string, ktEpoch?: number): Promise<void> {
    for (let tries = 1; tries <= 4; tries++) {
      const looked = await this.lookUp(account);
      if (ktEpoch !== undefined && (looked?.epoch ?? 0) < ktEpoch) {
        await sleep(tries * 1000);
        continue;
      }
      await this.removeRevokedNow(conversation, false);
      return;
    }
  }

  /** Commits the Remove of every device the verified lists no longer hold, when this device is the elector or `force`. */
  private async removeRevokedNow(
    conversation: Held,
    force: boolean,
    left: string[] = [],
  ): Promise<boolean> {
    type Found = { status: string; unverified: string[]; event?: Submit };
    const request = { groupId: conversation.groupId, force, left };
    let found = await this.engine.call<Found>('removeRevoked', request);
    if (found.unverified.length > 0) {
      for (const account of found.unverified) await this.lookUp(account);
      found = await this.engine.call<Found>('removeRevoked', request);
    }
    if (found.status !== 'commit' || !found.event)
      return found.status !== 'selfRevoked' && found.status !== 'selfLeft';
    try {
      await this.postCommit(conversation, found.event);
    } catch (error) {
      this.report('commit', error);
      return false;
    }
    return true;
  }

  // --- receiving ----------------------------------------------------------------------------------

  /** Reads the sync stream from the saved cursor, opens each event in order and acks what was read. */
  async sync(): Promise<void> {
    await this.exclusive(() => this.syncNow());
  }

  private async syncNow(): Promise<void> {
    if (this.callElsewhere()) {
      // The owner advances the cursor. Reopen its latest saved record under
      // the normal lock and resume delivery if the tab closes unexpectedly.
      if (!this.reread)
        this.reread = setTimeout(() => {
          this.reread = undefined;
          if (!this.stopped) this.background('sync', () => this.syncNow());
        }, 1600);
      return;
    }
    let pass = this.record.cursor;
    for (;;) {
      const page = await this.signed<{
        deliveries: Delivery[];
        nextCursor: string;
        hasMore: boolean;
      }>('GET', `/v1/sync?cursor=${encodeURIComponent(pass)}&limit=100`);
      let read = this.record.cursor;
      const broken: string[] = [];
      for (const delivery of page.deliveries) {
        if (this.isWaiting(delivery.conversationId)) this.park(delivery);
        else {
          const outcome = await this.receive(delivery);
          if (outcome === 'waits') this.park(delivery);
          else if (outcome === 'broken' && !broken.includes(delivery.conversationId))
            broken.push(delivery.conversationId);
        }
        read = delivery.cursor;
      }
      await this.drainWaiting(!page.hasMore, broken);
      if (read !== this.record.cursor) {
        this.record.cursor = read;
        await this.save();
        await this.signed('POST', '/v1/sync/ack', { cursor: read }).catch((error) =>
          this.report('sync', error),
        );
      }
      if (!page.hasMore) return;
      const next = page.deliveries.length > 0 ? read : page.nextCursor;
      if (next === pass) throw new Error('sync_stalled');
      pass = next;
    }
  }

  private isWaiting(conversationId: string): boolean {
    return this.record.waiting.some(
      (q) => q.conversationId === conversationId && q.deliveries.length > 0,
    );
  }

  private park(delivery: Delivery): void {
    const queue = this.record.waiting.find((q) => q.conversationId === delivery.conversationId);
    if (queue) queue.deliveries.push(delivery);
    else
      this.record.waiting.push({ conversationId: delivery.conversationId, deliveries: [delivery] });
  }

  private async drainWaiting(streamDone: boolean, broken: string[]): Promise<void> {
    const resynced: string[] = [];
    for (const id of broken) if (await this.resync(id)) resynced.push(id);
    const kept: ChatRecord['waiting'] = [];
    for (const queue of this.record.waiting) {
      let left = await this.readQueue(queue.deliveries);
      const stuck = left.length > 0 && (streamDone || left.length > WAITING_MAX);
      if (stuck && !resynced.includes(queue.conversationId)) {
        if (await this.resync(queue.conversationId)) {
          resynced.push(queue.conversationId);
          left = await this.readQueue(left, true);
        }
      }
      if (left.length > 0) kept.push({ conversationId: queue.conversationId, deliveries: left });
    }
    this.record.waiting = kept;
  }

  private async readQueue(deliveries: Delivery[], afterResync = false): Promise<Delivery[]> {
    const left: Delivery[] = [];
    for (const delivery of deliveries) {
      if (left.length > 0) {
        left.push(delivery);
        continue;
      }
      const outcome = await this.receive(delivery);
      if (outcome === 'waits' && !afterResync) left.push(delivery);
    }
    return left;
  }

  /** Joins the group again from its stored GroupInfo (a `resync` commit replacing this device's own leaf). */
  async resync(conversationId: string): Promise<boolean> {
    const held = this.held(conversationId);
    if (!held) return false;
    try {
      await this.engine
        .call('deleteGroup', { groupId: held.groupId })
        .catch((error) => this.report('sync', error));
      await this.join(held);
      return true;
    } catch (error) {
      this.report('resync', error);
      return false;
    }
  }
  private async receive(delivery: Delivery, retried = false): Promise<'read' | 'waits' | 'broken'> {
    const { event, conversationId } = delivery;
    const held = this.held(conversationId);
    try {
      if (event.kind === 'mls_welcome') {
        const opened = await this.engine.call<Opened>('open', { event });
        if (opened.groupId) {
          const { conversation: summary } = await this.signed<{ conversation: Summary }>(
            'GET',
            '/v1/conversations/' + encodeURIComponent(conversationId),
          );
          if (summary.mlsGroupId !== opened.groupId) throw new Error('invalid_group');
          await this.keep(fromSummary(summary, this.accountId));
          for (const account of opened.unverified ?? []) await this.lookUp(account);
        }
        return 'read';
      }
      if (!held) return 'read';
      const opened = await this.engine.call<Opened>('open', { groupId: held.groupId, event });
      if (opened.kind === 'application' && opened.message && opened.sender) {
        const sender = opened.sender.accountId;
        const body = opened.message;
        if (body.t === 'call' && !held.channelId && !held.request) {
          const signal = callMessageSchema.safeParse(body);
          if (signal.success && this.callListeners.size && this.reserveCall())
            this.broadcastCall({
              kind: 'signal',
              conversationId,
              message: signal.data,
              sender: opened.sender,
            });
        }
        if (body.t === 'call_log' && !held.channelId && !held.request) {
          const log = callLogMessageSchema.safeParse(body);
          if (log.success)
            remember(
              this.record,
              {
                id: event.id,
                conversationId,
                sender,
                at: Date.parse(event.createdAt) || Date.now(),
                pending: false,
                text: '',
                call: log.data,
              },
              sender !== this.accountId,
            );
        }
        if (body.t === 'reaction') rememberReaction(this.record, conversationId, body, sender);
        if (
          body.t === 'history' &&
          sender === this.accountId &&
          body.to === this.deviceId &&
          typeof body.sealed === 'string'
        ) {
          await this.importHistory(conversationId, body.sealed);
        }
        if (body.t === 'text' || (body.t === 'attachment' && validFile(body.file))) {
          const attachment = body.t === 'attachment' ? (body.file as Attachment) : undefined;
          remember(
            this.record,
            {
              id: event.id,
              conversationId,
              sender,
              text: typeof body.body === 'string' ? body.body : '',
              at: Date.parse(event.createdAt) || Date.now(),
              pending: false,
              attachment,
            },
            sender !== this.accountId,
          );
        }
      }
      if (opened.kind === 'control') {
        const account = String(opened.control?.accountId ?? '');
        if (opened.control?.t === 'instance_revoked') {
          await this.revoked(held, account, opened.control.ktEpoch as number | undefined);
        }
        if (opened.control?.t === 'member_left' && account && account !== this.accountId) {
          if (
            held.group &&
            held.admins.includes(this.accountId) &&
            held.members.includes(account)
          ) {
            await this.setGroupNow(
              held.id,
              held.members.filter((member) => member !== account),
            );
          } else {
            if (held.peer === account) held.peerLeft = true;
            await this.removeRevokedNow(held, false, [account]);
          }
        }
      }
      if (opened.kind === 'commit') {
        if (opened.removedSelf) {
          await this.engine.call('deleteGroup', { groupId: held.groupId });
          this.record.conversations = this.record.conversations.filter(
            (row) => row.id !== conversationId,
          );
        } else {
          if (held.group) await this.refreshRoster(held);
          if (!held.channelId)
            for (const leaf of opened.added ?? []) {
              if (leaf.accountId === this.accountId && leaf.instanceId !== this.deviceId) {
                await this.sendHistory(held, leaf.instanceId).catch((error) =>
                  this.report('send history', error),
                );
              }
            }
        }
      }
      return 'read';
    } catch (error) {
      if (!(error instanceof EngineError)) throw error;
      if (error.code === 'future_epoch') return 'waits';
      if (event.kind === 'mls_commit' && ['decrypt', 'invalid_state'].includes(error.code))
        return 'broken';
      if (!retried && error.code === 'join_refused') {
        const accounts = new Set(error.accounts);
        if (event.senderAccountId) accounts.add(event.senderAccountId);
        for (const account of accounts) await this.lookUp(account);
        return this.receive(delivery, true);
      }
      this.report('receive', error);
      return 'read';
    }
  }
  private async joinMissingNow() {
    const { conversations } = await this.signed<{ conversations: Summary[] }>(
      'GET',
      '/v1/conversations',
    );
    let changed = false;
    for (const summary of conversations) {
      if (summary.kind !== 'dm' && summary.kind !== 'group') continue;
      const row = fromSummary(summary, this.accountId);
      const held = this.held(summary.id);
      if (held) {
        if (held.request !== row.request) {
          held.request = row.request;
          changed = true;
        }
        continue;
      }
      try {
        await this.join(row);
      } catch (error) {
        this.report('join', error);
      }
    }
    if (changed) await this.save();
  }
  // The existing lowest-index leaf sends recent history only to a new leaf
  // of its own account. The engine verifies the recipient and seals each part.
  private async sendHistory(row: Held, instanceId: string) {
    const groupId = row.groupId;
    const members = await this.engine.call<Leaf[]>('members', { groupId });
    const own = members.filter(
      (leaf) => leaf.accountId === this.accountId && leaf.instanceId !== instanceId,
    );
    if (
      own.sort((left, right) => left.leafIndex - right.leafIndex)[0]?.instanceId !== this.deviceId
    )
      return;
    const parts: Message[][] = [];
    let chunk: Message[] = [];
    let size = 0;
    for (const message of this.record.messages
      .filter((item) => item.conversationId === row.id && !item.pending)
      .reverse()) {
      const length = new TextEncoder().encode(JSON.stringify(message)).length;
      if (chunk.length && size + length > 256 * 1024) {
        parts.push(chunk);
        size = 0;
        chunk = [];
      }
      chunk.push(message);
      size += length;
    }
    if (chunk.length) parts.push(chunk);
    for (const messages of parts) {
      const parameters = { instanceId, text: JSON.stringify({ messages }) };
      let sealed: string;
      try {
        sealed = await this.engine.call<string>('historySeal', parameters);
      } catch (error) {
        if (!(error instanceof EngineError) || error.code !== 'unverified') throw error;
        await this.lookUp(this.accountId);
        sealed = await this.engine.call<string>('historySeal', parameters);
      }
      const event = await this.engine.call<Submit>('seal', {
        groupId,
        text: JSON.stringify({ t: 'history', to: instanceId, sealed }),
      });
      await this.save();
      await this.signed('POST', '/v1/conversations/' + encodeURIComponent(row.id) + '/events', {
        ...event,
        to: instanceId,
      });
    }
  }
  private async importHistory(conversationId: string, sealed: string) {
    const text = await this.engine.call<string>('historyOpen', { sealed });
    const { messages } = JSON.parse(text) as { messages: Message[] };
    for (const message of messages.reverse()) {
      if (message.conversationId === conversationId && !message.pending)
        remember(this.record, message, false);
    }
    this.record.messages.sort((a, b) => a.at - b.at);
  }
  async attachment(
    id: string,
    input: FileSource,
    caption: string,
    upload: (bytes: Uint8Array<ArrayBuffer>) => Promise<string>,
  ) {
    return this.exclusive(async () => {
      const held = this.held(id);
      if (!held?.groupId) throw new Error('invalid_target');
      const file = await sealFile(this.engine, input, upload);
      const event = await this.postSealed(
        JSON.stringify({ v: 1, t: 'attachment', file, body: caption }),
        held,
      );
      remember(
        this.record,
        {
          id: event,
          conversationId: id,
          sender: this.accountId,
          text: caption,
          attachment: file,
          pending: false,
          at: Date.now(),
        },
        false,
      );
      await this.save();
    });
  }
  async openFile(file: Attachment, bytes: Uint8Array) {
    return this.exclusive(() => openFile(this.engine, file, bytes));
  }
  private async socketAuth() {
    const signed = await this.engine.call<Record<string, unknown>>('signSocket', {
      timestampMs: Date.now(),
    });
    return { ...signed, token: await this.api.token() };
  }
  private listen() {
    const socket = io(this.host.api + '/v1', {
      autoConnect: false,
      forceNew: true,
      reconnection: true,
      transports: ['websocket'],
      auth: (done) => {
        this.socketAuth().then(done, () => done({}));
      },
    });
    socket.on('call.incoming', (payload: unknown) => {
      const incoming = callIncomingEventSchema.safeParse(payload);
      if (!incoming.success) return;
      this.background('incoming call', async () => {
        const row = this.held(incoming.data.conversationId);
        if (
          row?.groupId &&
          !row.request &&
          !row.channelId &&
          !row.peerLeft &&
          this.callListeners.size &&
          this.reserveCall()
        )
          this.broadcastCall({ kind: 'incoming', payload: incoming.data });
      });
    });
    socket.on('call.updated', (payload: unknown) =>
      this.broadcastCall({ kind: 'updated', payload }),
    );
    socket.on('sync.nudge', ({ conversationId }: { conversationId?: string } = {}) =>
      this.background('sync', async () => {
        await this.syncNow();
        if (conversationId && this.held(conversationId)?.channelId)
          await this.reconcileChannel(conversationId);
      }),
    );
    socket.on('pending.ready', () => this.background('deliver', () => this.deliverPendingNow()));
    socket.on('keypackages.low', () => this.background('key packages', () => this.topUpNow()));
    socket.on('kt.epoch', () => this.background('history', () => this.checkOwnHistoryNow()));
    socket.on('connect', () => {
      this.publish();
      this.background('connect', async () => {
        await this.syncNow();
        await this.joinMissingNow();
        await this.deliverPendingNow();
      });
    });
    socket.on('disconnect', () => this.publish());
    this.socket = socket;
    socket.connect();
  }
  async privateChannel(id: string) {
    return this.exclusive(async () => {
      if (!this.held(id)) {
        await this.trustEpoch();
        const { conversation: summary } = await this.signed<{ conversation: Summary }>(
          'GET',
          '/v1/conversations/' + encodeURIComponent(id),
        );
        if (summary.kind !== 'channel') throw new Error('invalid_channel');
        await this.join(fromSummary(summary, this.accountId));
      }
      await this.reconcileChannel(id);
    });
  }
  async newPrivateChannel(channelId: string, channel: Record<string, unknown>) {
    return this.exclusive(async () => {
      if (this.host.platform === 'web') throw new Error('native_only');
      await this.trustEpoch();
      const admins = [this.accountId];
      const claimed = await this.claim(admins);
      const prepared = await this.engine.call<Prepared>('prepareChannel', {
        channelId,
        admins,
        claimed,
      });
      return this.createPrepared(prepared, { channel });
    });
  }
  private async reconcileChannel(id: string) {
    const row = this.held(id);
    if (!row?.channelId) return;
    const groupId = row.groupId;
    const held = await this.engine.call<{ admin: boolean; admins: string[]; members: string[] }>(
      'channelInfo',
      { groupId },
    );
    if (!held?.admin) return;
    const { conversation: summary } = await this.signed<{ conversation: Summary }>(
      'GET',
      '/v1/conversations/' + encodeURIComponent(id),
    );
    const seats = summary.members.filter((member) => member.state === 'joined');
    const admins = seats
      .filter((member) => member.role === 'admin' || member.role === 'owner')
      .map((member) => member.accountId)
      .sort();
    if (!admins.length) return;
    const members = seats
      .filter((member) => member.role === 'member' && !held.admins.includes(member.accountId))
      .map((member) => member.accountId)
      .sort();
    if (held.members.join() !== members.join())
      await this.postCommit(
        row,
        await this.engine.call<Submit>('channelMembers', { groupId, members }),
      );
    if (held.admins.join() !== admins.join())
      await this.postCommit(
        row,
        await this.engine.call<Submit>('channelAdmins', { groupId, admins }),
      );
  }
  async team(
    operation: {
      id: string;
      teamReference: string;
      capability: string;
      targetAccountIds: string[];
      finalized: boolean;
    },
    name: string,
    finalize: () => Promise<void>,
  ) {
    return this.exclusive(async () => {
      const headers = {
        'x-allo-team-capability': operation.teamReference,
        'x-homiio-team-operation': operation.capability,
      };
      const access = { operationId: operation.id };
      const prepare = () =>
        this.signed<{ conversationId: string }>('POST', '/v1/teams/prepare', access, headers);
      let snapshot: { conversationId: string };
      try {
        snapshot = await prepare();
      } catch (error) {
        if (!(error instanceof StepError) || error.status !== 404) throw error;
        await this.createGroupNow(
          operation.targetAccountIds,
          name,
          { teamOperationId: operation.id },
          headers,
        );
        snapshot = await prepare();
      }
      const id = snapshot.conversationId;
      if (!operation.finalized) {
        await this.syncNow();
        if (!this.held(id)) await this.joinMissingNow();
        const row = this.held(id);
        if (!row?.group) throw new Error('team_pending');
        const target = [...operation.targetAccountIds].sort();
        if ([...row.members].sort().join() !== target.join()) await this.setGroupNow(id, target);
        let confirmed = false;
        for (let count = 0; count < 60 && !this.stopped; count++) {
          const { conversation: summary } = await this.signed<{ conversation: Summary }>(
            'GET',
            '/v1/conversations/' + encodeURIComponent(id),
          );
          const joined = summary.members
            .filter((member) => member.state === 'joined')
            .map((member) => member.accountId)
            .sort();
          if (joined.join() === target.join()) {
            confirmed = true;
            break;
          }
          await sleep(500);
        }
        if (!confirmed) throw new Error('team_unconfirmed');
        await finalize();
      }
      const finished = await this.signed<{ conversationId: string }>(
        'POST',
        '/v1/teams/finish',
        access,
        headers,
      );
      return finished.conversationId ?? id;
    });
  }
}
