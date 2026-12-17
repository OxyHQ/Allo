/**
 * One app installation as a device of one account's chats, over the real engine: what the `integration/*.realdb`
 * suites drive the real backend with.
 *
 * It copies the flows of AlloSDK's `AlloChat` (`packages/sdk/bloom/state/allo-chat/AlloChat.bloom`), the client every
 * app runs, step for step: registration (`POST /v1/devices`, active at once), key packages, Key Transparency (the
 * epoch, audits, lookups, this account's own history), a 1:1 conversation with every verified device of both people
 * (created, or joined by external commit), sealing and opening, the sync stream with a receive queue per conversation and
 * resync from the stored GroupInfo, removed devices, deferred delivery to a person with no device, and the `/v1` socket
 * signed by the device. Every key and every MLS operation is the engine's (`engine.ts`); this file only performs the
 * HTTP and the socket the engine's answers ask for. Where it differs from `AlloChat` it says so.
 */

import { randomBytes } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import { APP_ASSERTION_HEADER, INITIAL_CURSOR, SOCKET_NAMESPACE } from '@allo/shared-types';
import { registerFixtureActor } from '../platform/oxySafetyFixture';
import { harnessAssertion } from '../platform/harness';
import { Engine, EngineError } from './engine';

/** Key packages kept on the server for a device, topped up below the low mark (`ALLO_KEY_PACKAGE_TARGET`, `_LOW`). */
export const KEY_PACKAGE_TARGET = 20;
export const KEY_PACKAGE_LOW = 8;
/** `ALLO_WAITING_MAX`: a conversation's queue past this resyncs. */
const WAITING_MAX = 200;
/** `KT_AUDIT_STEP`. */
const KT_AUDIT_STEP = 1000;

/** What a device needs of the server under test. */
export interface DeviceServer {
  readonly baseUrl: string;
  /** The test log's public keys (`KtDirectory.keys()`), for `ktUseLog`. */
  ktLog(): Promise<{ vrfPublicKey: string; signingPublicKey: string }>;
  /** Resolves once the log has published every queued device change. */
  ktSettled(): Promise<void>;
}

/** Allo answered an error (`{ error: { code } }`), or nothing answered (`unreachable`). */
export class StepError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(`${code} (${status})`);
  }
}

export interface Held {
  id: string;
  /** The conversation's `mlsGroupId`. */
  groupId: string;
  /** The other person of a 1:1 conversation; empty in a group. */
  peer: string;
  kind: 'dm' | 'group';
}

export interface Attachment {
  id: string;
  key: string;
  chunk: number;
  size: number;
  plain: number;
  kind: string;
  mime: string;
  name: string;
}

/** A message this device holds. `sender` and `senderInstance` are the MLS credential's, never the server's labels. */
export interface Message {
  id: string;
  conversationId: string;
  sender: string;
  senderInstance: string;
  text: string;
  attachment?: Attachment;
}

/** What `open` made of one event, kept for the suites' assertions. */
export interface OpenedEvent {
  conversationId: string;
  eventId: string;
  kind: string;
  /** The engine's error code when it refused the event. */
  refused?: string;
}

interface Record_ {
  conversations: Held[];
  messages: Message[];
  cursor: string;
  waiting: { conversationId: string; deliveries: Delivery[] }[];
  /** Messages to a person with no device yet (`queued:` in `AlloChat`). */
  queued: { id: string; person: string; text: string }[];
}

export interface Delivery {
  cursor: string;
  conversationId: string;
  event: ServerEvent;
}

export interface ServerEvent {
  id: string;
  conversationId: string;
  seq: number;
  kind: string;
  epoch: number;
  senderAccountId: string;
  senderInstanceId: string | null;
  payload: string;
  blobIds?: string[];
  createdAt: string;
}

/** A sealed event to post (`SubmitEventRequest`). */
export type Submit = {
  idempotencyKey: string;
  kind: string;
  epoch: number;
  payload: string;
  commit?: Record<string, unknown>;
  blobIds?: string[];
};

interface Opened {
  kind: string;
  groupId?: string;
  unverified?: string[];
  text?: string;
  message?: Record<string, unknown> | null;
  sender?: { accountId: string; instanceId: string } | null;
  control?: Record<string, unknown>;
  removedSelf?: boolean;
  accountsAdded?: string[];
  accountsRemoved?: string[];
}

export interface DeviceOptions {
  platform?: 'web' | 'android' | 'ios';
  name?: string;
  /** Upload key packages at start (default true). A device with none is in the log but nobody can add it. */
  keyPackages?: boolean;
  /** Listen on the `/v1` socket (default true). */
  socket?: boolean;
  /** A custom `fetch`, to lose or observe what goes on the wire. */
  fetch?: typeof fetch;
  /** The device this installation was before its state was lost (`replaces`): the server revokes it in the same step. */
  replaces?: string;
}

/** A device's sealed state, what an app keeps between runs (`exportSealed` under the storage key its vault holds). */
export interface SavedDevice {
  accountId: string;
  deviceId: string;
  /** The device's vault (the process's memory), which holds its storage key. */
  vault: string;
  sealed: string;
  options: DeviceOptions;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class TestDevice {
  deviceId = '';
  /** What `POST /v1/devices` answered (none for a reopened device). */
  registration: { device: { id: string }; replaced?: string | null } | null = null;
  record: Record_ = {
    conversations: [],
    messages: [],
    cursor: INITIAL_CURSOR,
    waiting: [],
    queued: [],
  };
  readonly opened: OpenedEvent[] = [];
  readonly socketEvents: { event: string; payload: unknown }[] = [];
  /** Failures of background steps (socket-triggered), for a suite to look at. */
  readonly errors: string[] = [];
  /** Set when this device learned it was removed (`instance_revoked` on a signed request). */
  removed = false;
  /** A Key Transparency problem with this account's own history (`ktAcceptHistory` refused it). */
  ktProblem: string | null = null;
  private socket: Socket | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private vault = `test.${randomBytes(12).toString('base64url')}`;

  private constructor(
    private readonly server: DeviceServer,
    readonly engine: Engine,
    readonly accountId: string,
    readonly options: DeviceOptions,
  ) {}

  /** A new installation: its keys made and registered (`POST /v1/devices`), then started. */
  static async install(
    server: DeviceServer,
    accountId: string,
    options: DeviceOptions = {},
  ): Promise<TestDevice> {
    const device = new TestDevice(server, await Engine.create(), accountId, options);
    await Engine.makeStorageKey(device.vault);
    await device.useTestLog();
    await device.register();
    // As `boot` does: the key packages go up right after the registration, before the log publishes the device (its
    // publication tells everyone who waits for this account that they can add it now).
    if (options.keyPackages !== false) await device.topUp();
    await server.ktSettled();
    await device.start();
    return device;
  }

  /** The same installation started again from its sealed state (`restoreSealed`): the same device, no registration. */
  static async reopen(
    server: DeviceServer,
    saved: SavedDevice,
    options: DeviceOptions = saved.options,
  ): Promise<TestDevice> {
    const engine = await Engine.create();
    await engine.callKeyed('restoreSealed', { sealed: saved.sealed }, saved.vault);
    const device = new TestDevice(server, engine, saved.accountId, options);
    device.vault = saved.vault;
    await device.useTestLog();
    const data = await engine.call<string>('appData');
    if (data) device.record = JSON.parse(data) as Record_;
    const headers = await engine.call<Record<string, string>>('signRequest', {
      method: 'GET',
      target: '/',
      timestampMs: 0,
    });
    device.deviceId = headers['X-Allo-Instance'];
    await device.start();
    return device;
  }

  // --- the device -------------------------------------------------------------------------------

  private async useTestLog(): Promise<void> {
    await this.engine.call('ktUseLog', await this.server.ktLog());
  }

  /** `register` in `AlloChat`: the engine's keys, the Oxy session and the harness's app assertion. */
  private async register(): Promise<void> {
    const keys = await this.engine.call<{ signingPublicKey: string; transferPublicKey: string }>(
      'prepareDevice',
    );
    const response = await this.fetch(`${this.server.baseUrl}/v1/devices`, {
      method: 'POST',
      headers: {
        authorization: this.bearer(),
        [APP_ASSERTION_HEADER]: harnessAssertion(this.accountId),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        platform: this.options.platform ?? 'web',
        displayName: this.options.name ?? 'test device',
        signingPublicKey: keys.signingPublicKey,
        transferPublicKey: keys.transferPublicKey,
        ...(this.options.replaces ? { replaces: this.options.replaces } : {}),
      }),
    });
    const answer = (await this.answer(response)) as NonNullable<TestDevice['registration']>;
    this.registration = answer;
    this.deviceId = answer.device.id;
    await this.engine.call('createIdentity', {
      accountId: this.accountId,
      instanceId: this.deviceId,
    });
  }

  /** `boot` after the engine is open: key packages, this account's history, the stream, missing chats, waiting messages. */
  private async start(): Promise<void> {
    await this.exclusive(async () => {
      if (this.options.keyPackages !== false) await this.topUpNow();
      await this.checkOwnHistoryNow();
      await this.syncNow();
      await this.joinMissingNow();
      await this.deliverPendingNow();
    });
    if (this.options.socket !== false) await this.listen();
  }

  /** Stops listening and waits for what is running; the state stays as it is (`saved()` keeps it). */
  async stop(): Promise<void> {
    this.stopped = true;
    this.socket?.disconnect();
    this.socket = null;
    await this.chain.catch(() => undefined);
  }

  /** The sealed state, as the app keeps it; `TestDevice.reopen` starts it again. */
  async saved(): Promise<SavedDevice> {
    return this.exclusive(async () => {
      await this.save();
      return {
        accountId: this.accountId,
        deviceId: this.deviceId,
        vault: this.vault,
        sealed: await this.engine.callKeyed<string>('exportSealed', {}, this.vault),
        options: this.options,
      };
    });
  }

  /** Stops and hands back the sealed state: an app quit. */
  async quit(): Promise<SavedDevice> {
    const saved = await this.saved();
    await this.stop();
    return saved;
  }

  private async save(): Promise<void> {
    await this.engine.call('setAppData', { data: JSON.stringify(this.record) });
  }

  /** One step at a time on this device (`exclusive`: the engine's state is changed by one step at once). */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** A step the socket asked for: run alone, its failure kept rather than thrown. */
  private background(step: string, work: () => Promise<void>): void {
    if (this.stopped) return;
    void this.exclusive(async () => {
      if (this.stopped) return;
      try {
        await work();
      } catch (error) {
        this.errors.push(`${step}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  // --- HTTP ---------------------------------------------------------------------------------------

  bearer(): string {
    return `Bearer ${registerFixtureActor(this.accountId)}`;
  }

  private get fetch(): typeof fetch {
    return this.options.fetch ?? fetch;
  }

  private async answer(response: Response): Promise<unknown> {
    const text = await response.text();
    if (response.ok) return text ? JSON.parse(text) : null;
    let code = `status_${response.status}`;
    let details: unknown;
    try {
      const body = JSON.parse(text) as { error?: { code?: string; details?: unknown } };
      if (body.error?.code) code = body.error.code;
      details = body.error?.details;
    } catch {
      // not JSON: the status is the code
    }
    throw new StepError(code, response.status, details);
  }

  /** An instance-signed request: the Oxy bearer and the device's signature over the exact target and body. */
  async signed<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    target: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const text = body === undefined ? '' : JSON.stringify(body);
    const signature = await this.engine.call<Record<string, string>>('signRequest', {
      method,
      target,
      timestampMs: Date.now(),
      body: text,
    });
    let response: Response;
    try {
      response = await this.fetch(`${this.server.baseUrl}${target}`, {
        method,
        headers: {
          ...signature,
          authorization: this.bearer(),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : text,
      });
    } catch (error) {
      throw new StepError('unreachable', 0, error instanceof Error ? error.message : error);
    }
    try {
      return (await this.answer(response)) as T;
    } catch (error) {
      if (error instanceof StepError && error.code === 'instance_revoked') this.removed = true;
      throw error;
    }
  }

  /** An Oxy-session request (Key Transparency, the devices list, a removal): no device signature. */
  async plain<T = any>(method: 'GET' | 'DELETE', target: string): Promise<T> {
    const response = await this.fetch(`${this.server.baseUrl}${target}`, {
      method,
      headers: { authorization: this.bearer() },
    });
    return (await this.answer(response)) as T;
  }

  // --- key packages -------------------------------------------------------------------------------

  async topUp(): Promise<void> {
    await this.exclusive(() => this.topUpNow());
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
    await this.useTestLog();
    const answer = await this.plain('GET', '/v1/kt/epoch');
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
        account,
        ...(answer as object),
      });
    } catch (error) {
      await this.auditAfter(error);
      accepted = await this.engine.call<Accepted>('ktAcceptLookup', {
        account,
        ...(answer as object),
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
      const fields = { account: this.accountId, ...(answer as object) };
      try {
        await this.engine.call('ktAcceptHistory', fields);
      } catch (error) {
        await this.auditAfter(error);
        await this.engine.call('ktAcceptHistory', fields);
      }
      await this.save();
      this.ktProblem = null;
    } catch (error) {
      if (error instanceof StepError && error.code === 'not_found') return;
      if (
        error instanceof EngineError &&
        (error.code === 'decrypt' || error.code === 'invalid_state')
      )
        this.ktProblem = error.message;
    }
  }

  /** The verified device list the engine holds for `account`. */
  async verifiedDevices(account: string): Promise<{ id: string }[]> {
    const list = await this.engine.call<{ devices: { id: string }[] } | null>('verifiedDevices', {
      account,
    });
    return list?.devices ?? [];
  }

  // --- devices ------------------------------------------------------------------------------------

  /** `GET /v1/devices` with the Oxy session. */
  async devices(): Promise<{ id: string }[]> {
    return (await this.plain<{ devices: { id: string }[] }>('GET', '/v1/devices')).devices;
  }

  /** Removes one of the account's devices (`DELETE /v1/devices/:id`, the Oxy session; Settings → Devices). */
  async removeDevice(id: string): Promise<void> {
    await this.plain('DELETE', `/v1/devices/${encodeURIComponent(id)}`);
  }

  // --- conversations ------------------------------------------------------------------------------

  held(conversationId: string): Held | undefined {
    return this.record.conversations.find((c) => c.id === conversationId);
  }

  heldWith(person: string): Held | undefined {
    return this.record.conversations.find((c) => c.kind === 'dm' && c.peer === person);
  }

  keep(conversation: Held): void {
    if (!this.held(conversation.id)) this.record.conversations.push(conversation);
  }

  /** The messages held for `conversationId`, in the order they were read. */
  timeline(conversationId: string): Message[] {
    return this.record.messages.filter((m) => m.conversationId === conversationId);
  }

  texts(conversationId: string): string[] {
    return this.timeline(conversationId).map((m) => m.text);
  }

  async epoch(conversationId: string): Promise<number | null> {
    const held = this.held(conversationId);
    if (!held) return null;
    return this.exclusive(() => this.engine.call<number>('epoch', { groupId: held.groupId }));
  }

  async members(
    conversationId: string,
  ): Promise<{ leafIndex: number; accountId: string; instanceId: string }[]> {
    const held = this.held(conversationId);
    if (!held) return [];
    return this.exclusive(() => this.engine.call('members', { groupId: held.groupId }));
  }

  // --- sending ------------------------------------------------------------------------------------

  /**
   * `send(text, to: person)`: into the conversation with them, made or joined first when this device is in none.
   * `queued` while there is no chat with them and the log lists no device of theirs. Throws what failed.
   */
  async send(text: string, to: string): Promise<'sent' | 'queued'> {
    return this.exclusive(() => this.sendNow(text, to));
  }

  private async sendNow(text: string, person: string): Promise<'sent' | 'queued'> {
    await this.trustEpoch();
    const theirs = await this.lookUp(person);
    const existing = await this.existingConversation(person);
    if (!existing && !(theirs?.devices.length ?? 0)) return this.queue(text, person);
    if (this.record.queued.some((q) => q.person === person)) {
      await this.deliver(person);
      if (this.record.queued.some((q) => q.person === person)) return this.queue(text, person);
    }
    await this.lookUp(this.accountId);
    const conversation = existing ?? (await this.create(person));
    await this.bringBack(conversation);
    await this.post(text, conversation);
    return 'sent';
  }

  /** `reply(text, in:)`: into a conversation this device is in. */
  async reply(text: string, conversationId: string): Promise<string> {
    return this.exclusive(async () => {
      const held = this.held(conversationId);
      if (!held) throw new Error(`not in ${conversationId}`);
      return this.post(text, held);
    });
  }

  /** The conversation with `person` this device holds, else the server's (joined now by external commit). */
  private async existingConversation(person: string): Promise<Held | null> {
    const held = this.heldWith(person);
    if (held) return held;
    const listed = await this.signed<{ conversations: Summary[] }>('GET', '/v1/conversations');
    for (const summary of listed.conversations) {
      if (summary.kind !== 'dm' || !summary.members.some((m) => m.accountId === person)) continue;
      return this.join({ id: summary.id, groupId: summary.mlsGroupId, peer: person, kind: 'dm' });
    }
    return null;
  }

  /** A new 1:1 conversation with every verified device of both people (their key packages claimed, each checked). */
  private async create(person: string): Promise<Held> {
    const instances: string[] = [];
    for (const account of [person, this.accountId])
      for (const device of await this.verifiedDevices(account))
        if (device.id !== this.deviceId) instances.push(device.id);
    let claimed: unknown[] = [];
    if (instances.length > 0)
      claimed = (
        await this.signed<{ keyPackages: unknown[] }>('POST', '/v1/key-packages/claim', {
          instanceIds: instances,
        })
      ).keyPackages;
    const direct = await this.engine.call<{
      groupId: string;
      request: Record<string, unknown>;
      groupInfo: string | null;
    }>('prepareDirect', { peer: person, claimed });
    await this.save();
    let created: { conversation: Summary; created: boolean };
    try {
      created = await this.signed('POST', '/v1/conversations', direct.request);
    } catch (error) {
      await this.engine.call('deleteGroup', { groupId: direct.groupId }).catch(() => undefined);
      throw error;
    }
    const id = created.conversation.id;
    if (created.created === false) {
      // The other side made it first: ours goes, theirs is joined.
      await this.engine.call('deleteGroup', { groupId: direct.groupId }).catch(() => undefined);
      return this.join({ id, groupId: created.conversation.mlsGroupId, peer: person, kind: 'dm' });
    }
    if (direct.request.initialCommit)
      await this.engine.call('mergePending', { groupId: direct.groupId });
    if (direct.groupInfo) {
      await this.signed('PUT', `/v1/conversations/${id}/group-info`, {
        epoch: 0,
        data: direct.groupInfo,
      }).catch(() => undefined);
    }
    const conversation: Held = { id, groupId: direct.groupId, peer: person, kind: 'dm' };
    this.keep(conversation);
    await this.save();
    return conversation;
  }

  /** Joins a conversation this device holds no leaf in, by external commit from its stored GroupInfo. */
  async join(conversation: Held): Promise<Held> {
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
    await this.save();
    try {
      await this.signed('POST', `/v1/conversations/${conversation.id}/events`, join.event);
    } catch (error) {
      await this.engine.call('clearPending', { groupId: join.groupId }).catch(() => undefined);
      throw error;
    }
    await this.engine.call('mergePending', { groupId: join.groupId });
    this.keep(conversation);
    await this.save();
    return conversation;
  }

  /**
   * `bringBack`: a 1:1 conversation whose other person holds no leaf (they left, or none of their devices is in it) gets
   * their verified devices added (`addDevices`, a member commit with its Welcome) before this device seals into it.
   */
  private async bringBack(conversation: Held): Promise<void> {
    if (conversation.kind !== 'dm') return;
    const members = await this.engine.call<{ accountId: string }[]>('members', {
      groupId: conversation.groupId,
    });
    if (members.some((m) => m.accountId === conversation.peer)) return;
    const answer = await this.signed<{ conversation: Summary }>('POST', '/v1/conversations', {
      kind: 'dm',
      mlsGroupId: randomBytes(32).toString('base64'),
      memberAccountIds: [conversation.peer],
      idempotencyKey: `back:${randomBytes(12).toString('base64url')}`,
    });
    if (answer.conversation.id !== conversation.id) throw new Error('invalid_answer');
    const theirs = await this.lookUp(conversation.peer);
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
  async postCommit(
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
        .catch(() => undefined);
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
    this.remember({
      id,
      conversationId: conversation.id,
      sender: this.accountId,
      senderInstance: this.deviceId,
      text,
    });
    await this.save();
    return id;
  }

  /** Seals one app message (`body`, its JSON) and posts it, looking up any account the engine cannot vouch for once. */
  async postSealed(body: string, conversation: Held, blobIds?: string[]): Promise<string> {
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
    if (blobIds?.length) event.blobIds = blobIds;
    await this.save();
    const answer = await this.signed<{ event: { id: string } }>(
      'POST',
      `/v1/conversations/${conversation.id}/events`,
      event,
    );
    return answer.event.id;
  }

  private remember(message: Message): void {
    if (this.record.messages.some((m) => m.id === message.id)) return;
    this.record.messages.push(message);
  }

  // --- deferred delivery --------------------------------------------------------------------------

  /** `queue`: kept on this device (sealed with its state), the wait recorded on Allo with no content. */
  private async queue(text: string, person: string): Promise<'queued'> {
    await this.signed('POST', '/v1/pending-chats', { recipient: person });
    this.record.queued.push({
      id: `queued:${randomBytes(12).toString('base64url')}`,
      person,
      text,
    });
    await this.save();
    return 'queued';
  }

  queuedFor(person: string): string[] {
    return this.record.queued.filter((q) => q.person === person).map((q) => q.text);
  }

  /** `deliverPending`: what waits for every person whose first device is in the log now. */
  async deliverPending(): Promise<void> {
    await this.exclusive(() => this.deliverPendingNow());
  }

  private async deliverPendingNow(): Promise<void> {
    const people = [...new Set(this.record.queued.map((q) => q.person))];
    if (people.length === 0) return;
    const ready = (await this.signed<{ ready: string[] }>('GET', '/v1/pending-chats/ready')).ready;
    for (const person of people)
      if (ready.includes(person) || this.heldWith(person)) await this.deliver(person);
  }

  /** `deliver(to:)`: what waits for `person`, oldest first, into their chat (made when there is none). */
  private async deliver(person: string): Promise<void> {
    try {
      await this.trustEpoch();
      const theirs = await this.lookUp(person);
      const existing = await this.existingConversation(person);
      if (!existing && !(theirs?.devices.length ?? 0)) return;
      await this.lookUp(this.accountId);
      const conversation = existing ?? (await this.create(person));
      await this.bringBack(conversation);
      for (const waiting of this.record.queued.filter((q) => q.person === person)) {
        await this.post(waiting.text, conversation);
        this.record.queued = this.record.queued.filter((q) => q.id !== waiting.id);
        await this.save();
      }
      await this.signed('DELETE', `/v1/pending-chats/${encodeURIComponent(person)}`).catch(
        () => undefined,
      );
    } catch (error) {
      this.errors.push(`deliver to ${person}: ${error instanceof Error ? error.message : error}`);
    }
  }

  // --- removed devices ----------------------------------------------------------------------------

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
  async removeRevoked(
    conversationId: string,
    force = false,
    left: string[] = [],
  ): Promise<boolean> {
    const held = this.held(conversationId);
    if (!held) return false;
    return this.exclusive(() => this.removeRevokedNow(held, force, left));
  }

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
    } catch {
      return false;
    }
    return true;
  }

  // --- receiving ----------------------------------------------------------------------------------

  /** Reads the sync stream from the saved cursor, opens each event in order and acks what was read. */
  async sync(): Promise<void> {
    await this.exclusive(() => this.syncNow());
  }

  /**
   * `syncNow`. One difference from `AlloChat`: a page that delivers nothing but has more (every entry on it withheld, as for
   * a supervised account's conversation it may not read) is followed by its `nextCursor` within this pass; `AlloChat`
   * asks for the same cursor again and never ends. The saved cursor is still the last delivery read, as in `AlloChat`.
   */
  private async syncNow(): Promise<void> {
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
        await this.signed('POST', '/v1/sync/ack', { cursor: read }).catch(() => undefined);
      }
      if (!page.hasMore) return;
      pass = page.deliveries.length > 0 ? read : page.nextCursor;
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
    const kept: Record_['waiting'] = [];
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
      await this.engine.call('deleteGroup', { groupId: held.groupId }).catch(() => undefined);
      await this.join(held);
      return true;
    } catch (error) {
      this.errors.push(
        `resync ${conversationId}: ${error instanceof Error ? error.message : error}`,
      );
      return false;
    }
  }

  /** Throws the group state of `conversationId` away and resyncs it (`AlloChat.resync`), alone. */
  async resyncNow(conversationId: string): Promise<boolean> {
    return this.exclusive(() => this.resync(conversationId));
  }

  private async receive(delivery: Delivery): Promise<'read' | 'waits' | 'broken'> {
    const { event, conversationId } = delivery;
    const held = this.held(conversationId);
    try {
      if (event.kind === 'mls_welcome') {
        const opened = await this.engine.call<Opened>('open', { event });
        this.opened.push({ conversationId, eventId: event.id, kind: opened.kind });
        if (opened.groupId) {
          const summary = (
            await this.signed<{ conversation: Summary }>(
              'GET',
              `/v1/conversations/${conversationId}`,
            )
          ).conversation;
          const peer =
            summary.kind === 'dm'
              ? (summary.members.find((m) => m.accountId !== this.accountId)?.accountId ?? '')
              : '';
          this.keep({
            id: conversationId,
            groupId: opened.groupId,
            peer,
            kind: summary.kind === 'dm' ? 'dm' : 'group',
          });
          for (const account of opened.unverified ?? [])
            await this.lookUp(account).catch(() => null);
        }
        return 'read';
      }
      if (!held) return 'read';
      const opened = await this.open(held, event);
      this.opened.push({ conversationId, eventId: event.id, kind: opened.kind });
      if (opened.kind === 'application' && opened.message && opened.sender) {
        const message = opened.message;
        const base = {
          id: event.id,
          conversationId,
          sender: opened.sender.accountId,
          senderInstance: opened.sender.instanceId,
        };
        if (message.t === 'text') this.remember({ ...base, text: String(message.body ?? '') });
        if (message.t === 'attachment')
          this.remember({
            ...base,
            text: String(message.caption ?? ''),
            attachment: message.file as Attachment,
          });
      }
      if (opened.kind === 'control' && opened.control?.t === 'instance_revoked') {
        await this.revoked(
          held,
          String(opened.control.accountId ?? ''),
          opened.control.ktEpoch as number | undefined,
        );
      }
      if (opened.kind === 'control' && opened.control?.t === 'member_left') {
        const account = String(opened.control.accountId ?? '');
        if (account && account !== this.accountId)
          await this.removeRevokedNow(held, false, [account]);
      }
      if (opened.kind === 'commit' && opened.removedSelf) {
        await this.engine.call('deleteGroup', { groupId: held.groupId }).catch(() => undefined);
        this.record.conversations = this.record.conversations.filter(
          (c) => c.id !== conversationId,
        );
      }
      return 'read';
    } catch (error) {
      if (!(error instanceof EngineError)) {
        this.errors.push(`receive ${event.id}: ${error instanceof Error ? error.message : error}`);
        return 'read';
      }
      this.opened.push({
        conversationId,
        eventId: event.id,
        kind: event.kind,
        refused: error.code,
      });
      if (error.code === 'future_epoch') return 'waits';
      if (
        event.kind === 'mls_commit' &&
        (error.code === 'decrypt' || error.code === 'invalid_state')
      )
        return 'broken';
      if (error.code === 'join_refused' && held) {
        // An external joiner this device could not vouch for: look its account up once and try again.
        for (const account of error.accounts) await this.lookUp(account).catch(() => null);
        if (event.senderAccountId) await this.lookUp(event.senderAccountId).catch(() => null);
        try {
          await this.open(held, event);
        } catch {
          // refused again: the joiner is not in its account's verified list
        }
      }
      return 'read';
    }
  }

  private open(held: Held, event: ServerEvent): Promise<Opened> {
    return this.engine.call<Opened>('open', { groupId: held.groupId, event });
  }

  /** `joinMissing`: every 1:1 conversation of the account this device is not in yet, joined by external commit. */
  async joinMissing(): Promise<void> {
    await this.exclusive(() => this.joinMissingNow());
  }

  private async joinMissingNow(): Promise<void> {
    const listed = await this.signed<{ conversations: Summary[] }>('GET', '/v1/conversations');
    for (const summary of listed.conversations) {
      if (summary.kind !== 'dm' || this.held(summary.id)) continue;
      const peer = summary.members.find((m) => m.accountId !== this.accountId)?.accountId ?? '';
      try {
        await this.join({ id: summary.id, groupId: summary.mlsGroupId, peer, kind: 'dm' });
      } catch (error) {
        this.errors.push(`join ${summary.id}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  // --- the socket ---------------------------------------------------------------------------------

  /** The handshake's `auth`: the Oxy token and this device's signature over `GET /socket`, made anew on every connect. */
  private async socketAuth(): Promise<Record<string, unknown>> {
    const signed = await this.engine.call<Record<string, unknown>>('signSocket', {
      timestampMs: Date.now(),
    });
    return { ...signed, token: registerFixtureActor(this.accountId) };
  }

  private async listen(): Promise<void> {
    const socket = io(`${this.server.baseUrl}${SOCKET_NAMESPACE}`, {
      autoConnect: false,
      reconnection: true,
      reconnectionDelay: 250,
      transports: ['websocket'],
      auth: (cb) => {
        this.socketAuth().then(cb, () => cb({}));
      },
    });
    socket.onAny((event: string, payload: unknown) => this.socketEvents.push({ event, payload }));
    socket.on('sync.nudge', () => this.background('sync', () => this.syncNow()));
    socket.on('pending.ready', () => this.background('deliver', () => this.deliverPendingNow()));
    socket.on('keypackages.low', () => this.background('key packages', () => this.topUpNow()));
    socket.on('kt.epoch', () => this.background('own history', () => this.checkOwnHistoryNow()));
    socket.on('connect', () =>
      this.background('connect', async () => {
        await this.syncNow();
        await this.deliverPendingNow();
      }),
    );
    this.socket = socket;
    const connected = new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', (error) => reject(error));
    });
    socket.connect();
    await connected;
  }

  get connected(): boolean {
    return this.socket?.connected ?? false;
  }
}

/** The parts of `ConversationSummary` a device reads. */
export interface Summary {
  id: string;
  kind: string;
  mlsGroupId: string;
  epoch: number;
  members: { accountId: string; state: string; inbox?: string }[];
}
