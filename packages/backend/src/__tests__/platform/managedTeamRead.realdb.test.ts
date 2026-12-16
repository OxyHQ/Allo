/**
 * `GET /v1/managed-teams/:source/:ref` (`routes/v1/managedTeams.ts`): what `allo.you/team/<source>/<ref>` opens for a
 * member of a managed team (a Homiio case's team chat, `docs/platform/managed-teams.md`).
 *
 * The rules under test: a joined member (the owner or a collaborator) gets the conversation; anyone else gets the same
 * 404 as a team that does not exist, so the answer is no oracle of which cases have a team; a member removed by the
 * source's operation loses it and one added gains it, as the conversation's membership says; the source is part of the
 * address. The team row is written as `createConversation` writes it for a managed creation.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { uuidv7 } from '@oxy.so/db';
import { errorResponseSchema, managedTeamResponseSchema } from '@allo/shared-types';
import * as schema from '../../db/schema';
import {
  accountId,
  createPlatformHarness,
  expectParses,
  groupOfThree,
  TestInstance,
  USER_HEADER,
  type PlatformHarness,
} from './harness';

let h: PlatformHarness;

beforeAll(async () => {
  h = await createPlatformHarness();
}, 180_000);

afterAll(async () => {
  await h?.drop();
});

beforeEach(() => {
  h.realtime.reset();
});

let caseCounter = 0;
const caseId = () => `case-${process.pid}-${++caseCounter}`;

/** A group of three made a Homiio case's managed team, frozen on its operation as creation leaves it. */
async function teamOfThree() {
  const group = await groupOfThree(h.app);
  const reference = caseId();
  await h.db.insert(schema.managedTeams).values({
    id: group.conversationId,
    source: 'homiio',
    sourceReference: reference,
    readCapabilityHash: `hash-${reference}`,
    operationId: `op-${reference}`,
    frozen: true,
    targetAccountIds: [group.a.accountId, group.b.accountId, group.c.accountId].sort(),
  });
  return { ...group, reference };
}

const read = (who: TestInstance, source: string, reference: string) =>
  who.signed('get', `/v1/managed-teams/${source}/${encodeURIComponent(reference)}`);

describe('GET /v1/managed-teams/:source/:ref', () => {
  it('answers the owner its team, frozen while an operation is unfinished', async () => {
    const team = await teamOfThree();
    const res = await read(team.a, 'homiio', team.reference);
    expect(res.status).toBe(200);
    expect(expectParses(managedTeamResponseSchema, res.body)).toEqual({
      conversationId: team.conversationId,
      source: 'homiio',
      sourceReference: team.reference,
      ownerAccountId: team.a.accountId,
      frozen: true,
    });
  });

  it('answers a collaborator the same conversation, released once the operation finished', async () => {
    const team = await teamOfThree();
    await h.db
      .update(schema.managedTeams)
      .set({ frozen: false })
      .where(eq(schema.managedTeams.id, team.conversationId));
    const res = await read(team.b, 'homiio', team.reference);
    expect(res.status).toBe(200);
    const body = expectParses(managedTeamResponseSchema, res.body);
    expect(body.conversationId).toBe(team.conversationId);
    expect(body.ownerAccountId).toBe(team.a.accountId);
    expect(body.frozen).toBe(false);
  });

  it('refuses a non-member with the same 404 as a team that does not exist', async () => {
    const team = await teamOfThree();
    const outsider = await TestInstance.register(h.app, accountId('out'));
    const refused = await read(outsider, 'homiio', team.reference);
    const missing = await read(outsider, 'homiio', caseId());
    expect(refused.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(expectParses(errorResponseSchema, refused.body)).toEqual(
      expectParses(errorResponseSchema, missing.body),
    );
  });

  it('follows the membership the operations converge on: removed loses it, added gains it', async () => {
    const team = await teamOfThree();
    const newcomer = await TestInstance.register(h.app, accountId('new'));
    expect((await read(newcomer, 'homiio', team.reference)).status).toBe(404);

    await h.db
      .update(schema.conversationMembers)
      .set({ state: 'removed' })
      .where(
        and(
          eq(schema.conversationMembers.conversationId, team.conversationId),
          eq(schema.conversationMembers.accountId, team.c.accountId),
        ),
      );
    await h.db.insert(schema.conversationMembers).values({
      id: uuidv7(),
      conversationId: team.conversationId,
      accountId: newcomer.accountId,
      role: 'member',
      state: 'joined',
    });

    expect((await read(team.c, 'homiio', team.reference)).status).toBe(404);
    const added = await read(newcomer, 'homiio', team.reference);
    expect(added.status).toBe(200);
    expect(expectParses(managedTeamResponseSchema, added.body).conversationId).toBe(
      team.conversationId,
    );
    expect((await read(team.b, 'homiio', team.reference)).status).toBe(200);
  });

  it('takes the source as part of the address', async () => {
    const team = await teamOfThree();
    expect((await read(team.b, 'other', team.reference)).status).toBe(404);
    expect((await read(team.b, 'Not_A_Source', team.reference)).status).toBe(400);
  });

  it('needs the device signature, not the session alone', async () => {
    const team = await teamOfThree();
    const res = await request(h.app)
      .get(`/v1/managed-teams/homiio/${team.reference}`)
      .set(USER_HEADER, team.b.accountId);
    expect(res.status).toBe(401);
  });
});
