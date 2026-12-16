/**
 * Homiio's managed team chats, the real engine against the real backend and a Homiio fixture: a case owner's device
 * opens, grows and shrinks a group whose membership Homiio decides (`/v1/teams/prepare|finish`, its operation read back
 * from Homiio with Allo's service token), while the group itself is MLS between the members' devices.
 *
 * AlloSDK has no team chat yet, so the group is driven with the engine's group operations directly (`createGroup`,
 * `addDevices` with key packages verified against Key Transparency, `removeRevoked` with the account that leaves, and a
 * `commit` with no change for an account that holds no leaf), with the device's own signing, posting and sync
 * (`device.ts`). The account changes ride on the commit (`addedAccountIds`, `removedAccountIds`), which is what Allo checks
 * against Homiio's operation.
 */
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { TeamOperation } from '@oxy.so/homiio-sdk';
import { alloTeamForOxyService } from '@oxy.so/allo-sdk/server';
import { SERVICE_AUDIENCE as HOMIIO_SERVICE_AUDIENCE } from '@oxy.so/homiio-sdk/server';
import { HOMIIO_TEAM_OPERATION_HEADER } from '@oxy.so/homiio-contracts';
import { TEAM_CAPABILITY_HEADER } from '@oxy.so/allo-contracts';
import { managedTeams, conversations } from '../../db/schema';
import { fixtureOxy } from '../platform/oxySafetyFixture';
import { StepError, type Held, type Submit, type Summary, type TestDevice } from './device';
import { Harness, stopAll, waitFor, waitForText, waitHeld } from './harness';

const team = alloTeamForOxyService(fixtureOxy);

const h = new Harness();
const operations = new Map<string, { value: TeamOperation; capability: string }>();
const realFetch = globalThis.fetch;
let sourceOffline = false;
beforeAll(async () => {
  await h.boot();
  globalThis.fetch = (async (url, init) => {
    const request = new Request(url, init);
    if (request.url === 'https://api.homiio.com/api/v1/team-chat/operations/read') {
      if (sourceOffline) throw new Error('source disconnected');
      // Homiio requires a service token for its own audience on this read.
      const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      const claims = JSON.parse(
        Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString() || '{}',
      );
      if (claims.type !== 'service' || claims.aud !== HOMIIO_SERVICE_AUDIENCE)
        return Response.json({ code: 'MISSING_TOKEN' }, { status: 401 });
      const id = (await request.json()).operationId;
      const entry = operations.get(id);
      if (!entry || request.headers.get('x-homiio-team-operation') !== entry.capability)
        return Response.json(
          { error: { code: 'not_found', message: 'Not found' } },
          { status: 404 },
        );
      return Response.json(entry.value);
    }
    if (String(url).startsWith('https://api.allo.you/'))
      return realFetch(String(url).replace('https://api.allo.you', h.baseUrl), init);
    return realFetch(url, init);
  }) as typeof fetch;
}, 180_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await h.shutdown();
});

interface Access {
  operationId: string;
  operationCapability: string;
  teamReference: string;
}

function operation(
  owner: string,
  reference: string,
  targets: string[],
  action: 'open' | 'add' | 'remove' = 'open',
  caseId = 'case-ref',
) {
  const id = h.unique('operation');
  const capability = randomBytes(32).toString('base64url');
  const value: TeamOperation = {
    id,
    caseId,
    ownerAccountId: owner,
    action,
    targetAccountIds: [...targets].sort(),
    teamReferenceHash: createHash('sha256').update(reference).digest('hex'),
    finalized: false,
  };
  operations.set(id, { value, capability });
  const access: Access = {
    operationId: id,
    operationCapability: capability,
    teamReference: reference,
  };
  return { value, access };
}

const teamHeaders = (access: Access) => ({
  [TEAM_CAPABILITY_HEADER]: access.teamReference,
  [HOMIIO_TEAM_OPERATION_HEADER]: access.operationCapability,
});

const prepareTeam = (device: TestDevice, access: Access) =>
  device.signed(
    'POST',
    '/v1/teams/prepare',
    { operationId: access.operationId },
    teamHeaders(access),
  );
const finishTeam = (device: TestDevice, access: Access) =>
  device.signed(
    'POST',
    '/v1/teams/finish',
    { operationId: access.operationId },
    teamHeaders(access),
  );

/** What a device prepared to create a team's group, kept so a retry after a lost reply posts the same request. */
const creations = new Map<
  string,
  { device: TestDevice; groupId: string; request: Record<string, unknown>; conversationId?: string }
>();

/**
 * The owner's device opens the team's group: a new MLS group with this device's leaf, and (when the members have
 * verified devices with key packages) the member commit adding them, posted with the conversation. Once per operation:
 * a second call posts the same request again, or reads the conversation it made.
 */
async function createTeam(owner: TestDevice, access: Access, members: string[]): Promise<Held> {
  return owner.exclusive(async () => {
    let made = creations.get(access.operationId);
    if (made?.conversationId) {
      const { conversation } = await owner.signed<{ conversation: Summary }>(
        'GET',
        `/v1/conversations/${made.conversationId}`,
      );
      return owner.held(conversation.id)!;
    }
    if (!made) {
      const groupId = randomBytes(16).toString('base64');
      await owner.engine.call('createGroup', { groupId });
      const devices: string[] = [];
      for (const account of members) {
        const list = await owner.lookUp(account);
        for (const d of list?.devices ?? []) devices.push(d.id);
      }
      let initialCommit: Submit | null = null;
      if (devices.length > 0) {
        const claim = await owner.signed<{ keyPackages: unknown[] }>(
          'POST',
          '/v1/key-packages/claim',
          {
            instanceIds: devices,
          },
        );
        initialCommit = (
          await owner.engine.call<{ event: Submit | null }>('addDevices', {
            groupId,
            claimed: claim.keyPackages,
          })
        ).event;
      }
      made = {
        device: owner,
        groupId,
        request: {
          kind: 'group',
          teamOperationId: access.operationId,
          mlsGroupId: groupId,
          memberAccountIds: members,
          idempotencyKey: randomBytes(16).toString('hex'),
          ...(initialCommit ? { initialCommit } : {}),
        },
      };
      creations.set(access.operationId, made);
    }
    const answer = await owner.signed<{ conversation: Summary }>(
      'POST',
      '/v1/conversations',
      made.request,
      teamHeaders(access),
    );
    expect(answer.conversation.mlsGroupId).toBe(made.groupId);
    if (made.request.initialCommit)
      await owner.engine.call('mergePending', { groupId: made.groupId });
    made.conversationId = answer.conversation.id;
    const held: Held = {
      id: answer.conversation.id,
      groupId: made.groupId,
      peer: '',
      kind: 'group',
    };
    owner.keep(held);
    return held;
  });
}

/**
 * Posts a team commit, merged once Allo took it. A reply that never came is asked again with the same idempotency key
 * (Allo answers the event it already holds); only a refusal clears the pending commit.
 */
async function postTeamCommit(device: TestDevice, conversation: Held, event: Submit) {
  const target = `/v1/conversations/${conversation.id}/events`;
  try {
    try {
      await device.signed('POST', target, event);
    } catch (error) {
      if (!(error instanceof StepError) || error.code !== 'unreachable') throw error;
      await device.signed('POST', target, event);
    }
  } catch (error) {
    await device.engine.call('clearPending', { groupId: conversation.groupId });
    throw error;
  }
  await device.engine.call('mergePending', { groupId: conversation.groupId });
}

/** The owner's device adds every verified device of `account` (`addDevices`), naming the account it brings in. */
async function addMember(owner: TestDevice, conversation: Held, account: string): Promise<void> {
  await owner.exclusive(async () => {
    const list = await owner.lookUp(account);
    const claim = await owner.signed<{ keyPackages: unknown[] }>('POST', '/v1/key-packages/claim', {
      instanceIds: (list?.devices ?? []).map((d) => d.id),
    });
    const added = await owner.engine.call<{ event: Submit | null }>('addDevices', {
      groupId: conversation.groupId,
      claimed: claim.keyPackages,
    });
    if (!added.event) throw new Error(`no device of ${account} to add`);
    added.event.commit = { ...added.event.commit, addedAccountIds: [account] };
    await postTeamCommit(owner, conversation, added.event);
  });
}

/**
 * The owner's device takes `account` out: every leaf of theirs (`removeRevoked` with the account that leaves), or, when
 * they hold none, a commit that changes no leaf. Either way the epoch moves and the commit names the account.
 */
async function removeMember(owner: TestDevice, conversation: Held, account: string): Promise<void> {
  await owner.exclusive(async () => {
    const found = await owner.engine.call<{ status: string; event?: Submit }>('removeRevoked', {
      groupId: conversation.groupId,
      force: true,
      left: [account],
    });
    let event: Submit;
    if (found.status === 'commit' && found.event) event = found.event;
    else {
      expect(found.status).toBe('clean');
      const out = await owner.engine.call<{ commit: string; groupInfo: string; epoch: number }>(
        'commit',
        { groupId: conversation.groupId, add: [], remove: [] },
      );
      event = {
        idempotencyKey: randomBytes(16).toString('hex'),
        kind: 'mls_commit',
        epoch: out.epoch,
        payload: out.commit,
        commit: {
          newEpoch: out.epoch + 1,
          kind: 'member',
          addedLeaves: [],
          removedLeaves: [],
          groupInfo: out.groupInfo,
        },
      };
    }
    event.commit = { ...event.commit, removedAccountIds: [account] };
    await postTeamCommit(owner, conversation, event);
  });
}

/** Resolves once Allo holds exactly `members` as the conversation's joined accounts. */
async function confirmMembers(device: TestDevice, conversationId: string, members: string[]) {
  const expected = [...members].sort().join('\0');
  let found: Summary | null = null;
  await waitFor(async () => {
    found = (
      await device.signed<{ conversation: Summary }>('GET', `/v1/conversations/${conversationId}`)
    ).conversation;
    return (
      found.members
        .filter((m) => m.state === 'joined')
        .map((m) => m.accountId)
        .sort()
        .join('\0') === expected
    );
  });
  return found!;
}

it('freezes through source failure and lost finalization, resumes the same operation, removes all future delivery without deleting history', async () => {
  const ownerId = h.account('owner');
  const memberId = h.account('member');
  const owner = await h.install(ownerId, 'owner');
  const member = await h.install(memberId, 'member', { platform: 'ios' });
  const reference = randomBytes(32).toString('base64url');
  const create = operation(ownerId, reference, [ownerId, memberId]);
  try {
    const group = await createTeam(owner, create.access, [memberId]);
    const snapshot = await team.snapshot(reference);
    expect(snapshot?.frozen).toBe(true);
    await waitHeld(member, group.id);
    // Frozen: Allo takes no message until Homiio's operation is finished.
    await expect(owner.reply('paused-before-finalization', group.id)).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(finishTeam(owner, create.access)).rejects.toThrow();
    create.value.finalized = true;
    sourceOffline = true;
    await expect(finishTeam(owner, create.access)).rejects.toThrow();
    expect((await team.snapshot(reference))?.frozen).toBe(true);
    sourceOffline = false;
    await finishTeam(owner, create.access);
    await finishTeam(owner, create.access); // lost response/replay
    await owner.reply('after-finalization', group.id);
    await waitForText(member, group.id, 'after-finalization');
    expect(member.timeline(group.id)[0].sender).toBe(ownerId);

    const remove = operation(ownerId, reference, [ownerId], 'remove');
    await prepareTeam(owner, remove.access);
    await expect(owner.reply('future-members-only', group.id)).rejects.toMatchObject({
      code: 'unavailable',
    });
    await removeMember(owner, group, memberId);
    const confirmed = await confirmMembers(owner, group.id, [ownerId]);
    expect(confirmed.epoch).toBeGreaterThan(snapshot!.epoch);
    expect((await team.snapshot(reference))?.frozen).toBe(true);
    await expect(finishTeam(owner, remove.access)).rejects.toThrow();
    const resumed = await prepareTeam(owner, remove.access);
    expect(resumed?.operationId).toBe(remove.value.id);
    remove.value.finalized = true;
    await finishTeam(owner, remove.access);
    await owner.reply('future-members-only', group.id);

    // The member's device learns it was removed (the commit's `removedSelf`) and keeps what it read.
    await waitFor(async () => {
      await member.sync();
      return member.held(group.id) === undefined;
    });
    expect(member.texts(group.id)).toContain('after-finalization');
    expect(member.texts(group.id)).not.toContain('future-members-only');
    await expect(prepareTeam(owner, create.access)).rejects.toThrow();
    const rows = await h.db.select().from(managedTeams).where(eq(managedTeams.id, group.id));
    expect(rows[0].readCapabilityHash).not.toBe(reference);
    expect(JSON.stringify(rows)).not.toContain('after-finalization');
  } finally {
    sourceOffline = false;
    await stopAll(owner, member);
  }
}, 60_000);

it('rejects another owner, wrong capabilities and off-source additions; a leafless account can be removed with an epoch change', async () => {
  const ownerId = h.account('owner');
  const strangerId = h.account('stranger');
  const leafless = h.account('leafless');
  const owner = await h.install(ownerId, 'owner');
  const stranger = await h.install(strangerId, 'stranger');
  const reference = randomBytes(32).toString('base64url');
  const create = operation(ownerId, reference, [ownerId, leafless], 'open', h.unique('case'));
  try {
    await expect(createTeam(stranger, create.access, [ownerId, leafless])).rejects.toThrow();
    creations.delete(create.access.operationId);
    const group = await createTeam(owner, create.access, [leafless]);
    expect(await team.snapshot(randomBytes(32).toString('base64url'))).toBeNull();
    await expect(
      prepareTeam(owner, { ...create.access, operationCapability: 'wrong' }),
    ).rejects.toThrow();
    create.value.finalized = true;
    await finishTeam(owner, create.access);
    const remove = operation(ownerId, reference, [ownerId], 'remove', create.value.caseId);
    await prepareTeam(owner, remove.access);
    await removeMember(owner, group, leafless);
    const confirmed = await confirmMembers(owner, group.id, [ownerId]);
    expect(confirmed.epoch).toBeGreaterThan(0);
    remove.value.finalized = true;
    await finishTeam(owner, remove.access);
    // Homiio named no addition: Allo refuses it.
    await expect(addMember(owner, group, strangerId)).rejects.toMatchObject({ status: 403 });
    expect((await team.snapshot(reference))?.memberAccountIds).toEqual([ownerId]);
    const again = await createTeam(owner, create.access, [leafless]);
    expect(again.id).toBe(group.id);
    expect(
      (await h.db.select().from(conversations).where(eq(conversations.id, group.id))).length,
    ).toBe(1);
  } finally {
    await stopAll(owner, stranger);
  }
}, 60_000);

it('lost create and MLS replies retry one group and one accepted membership effect', async () => {
  const ownerId = h.account('owner');
  const memberId = h.account('member');
  let loseCreate = true;
  let loseCommit = false;
  const owner = await h.install(ownerId, 'owner', {
    fetch: (async (url, init) => {
      const response = await globalThis.fetch(url, init);
      if (
        loseCreate &&
        String(url).endsWith('/v1/conversations') &&
        init?.method === 'POST' &&
        response.ok
      ) {
        loseCreate = false;
        throw new Error('create reply lost');
      }
      if (loseCommit && String(url).endsWith('/events') && init?.method === 'POST' && response.ok) {
        loseCommit = false;
        throw new Error('MLS reply lost');
      }
      return response;
    }) as typeof fetch,
  });
  const member = await h.install(memberId, 'member', { platform: 'ios' });
  const reference = randomBytes(32).toString('base64url');
  const create = operation(ownerId, reference, [ownerId], 'open', h.unique('case'));
  try {
    await expect(createTeam(owner, create.access, [])).rejects.toMatchObject({
      code: 'unreachable',
    });
    const group = await createTeam(owner, create.access, []);
    create.value.finalized = true;
    await finishTeam(owner, create.access);
    const add = operation(ownerId, reference, [ownerId, memberId], 'add', create.value.caseId);
    await prepareTeam(owner, add.access);
    loseCommit = true;
    await addMember(owner, group, memberId);
    expect(loseCommit).toBe(false);
    const added = await confirmMembers(owner, group.id, [ownerId, memberId]);
    add.value.finalized = true;
    await finishTeam(owner, add.access);
    await waitHeld(member, group.id);
    expect((await team.snapshot(reference))?.epoch).toBe(added.epoch);
    await owner.reply('after recovered add', group.id);
    await waitForText(member, group.id, 'after recovered add');
    const remove = operation(ownerId, reference, [ownerId], 'remove', create.value.caseId);
    await prepareTeam(owner, remove.access);
    loseCommit = true;
    await removeMember(owner, group, memberId);
    expect(loseCommit).toBe(false);
    const removed = await confirmMembers(owner, group.id, [ownerId]);
    remove.value.finalized = true;
    await finishTeam(owner, remove.access);
    expect((await team.snapshot(reference))?.epoch).toBe(removed.epoch);
    expect(
      (
        await h.db
          .select()
          .from(managedTeams)
          .where(eq(managedTeams.readCapabilityHash, create.value.teamReferenceHash))
      ).length,
    ).toBe(1);
  } finally {
    await stopAll(owner, member);
  }
}, 60_000);
