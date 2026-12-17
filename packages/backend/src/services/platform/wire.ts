/**
 * Row → wire shape, for every v1 response.
 *
 * Each projection is built to PARSE with its `@allo/shared-types` schema; the
 * conformance test parses real responses through them. Nullable fields are
 * emitted as `null`, never omitted — `ClientInstance` says so.
 */

import type {
  ClientInstance,
  ConversationEvent,
  ConversationSummary,
  Call,
  Status,
} from '@allo/shared-types';
import type { ConversationRow, LeafRow, MemberRow } from '../../db/platform/conversationRepository';
import type { EventReadRow } from '../../db/platform/eventRepository';
import type { InstanceRow } from '../../db/platform/instanceRepository';
import type { CallParticipantRow, CallRow } from '../../db/platform/callRepository';
import type { StatusRow } from '../../db/platform/statusRepository';

const iso = (date: Date): string => date.toISOString();
const isoOrNull = (date: Date | null): string | null => (date ? date.toISOString() : null);

export function toClientInstance(row: InstanceRow): ClientInstance {
  return {
    id: row.id,
    accountId: row.accountId,
    appId: row.appId,
    platform: row.platform,
    displayName: row.displayName,
    signingPublicKey: row.signingPublicKey,
    transferPublicKey: row.transferPublicKey,
    status: row.status,
    enrolledAt: isoOrNull(row.enrolledAt),
    revokedAt: isoOrNull(row.revokedAt),
    lastSeenAt: isoOrNull(row.lastSeenAt),
    approvedByInstanceId: row.approvedByInstanceId,
    approvalSignature: row.approvalSignature,
    enrollmentChallenge: publishedChallenge(row),
    createdAt: iso(row.createdAt),
  };
}

/**
 * The challenge of a row the retired enrollment flow approved: published once it was SIGNED, null otherwise (a device
 * registered through `POST /v1/devices` has none).
 */
export function publishedChallenge(
  row: Pick<InstanceRow, 'status' | 'enrollmentChallenge' | 'approvalSignature'>,
): string | null {
  if (row.status === 'pending' || row.approvalSignature === null) return null;
  return row.enrollmentChallenge;
}

/** A call and its rung devices, as any participant may see it. */
export function toCall(row: CallRow, participants: readonly CallParticipantRow[]): Call {
  return {
    id: row.id,
    conversationId: row.conversationId,
    initiatorAccountId: row.initiatorAccountId,
    initiatorInstanceId: row.initiatorInstanceId,
    mode: row.mode,
    state: row.state,
    relayed: row.relayed,
    group: row.group,
    participants: participants.map((one) => ({
      accountId: one.accountId,
      instanceId: one.instanceId,
      state: one.state,
      joinedAt: isoOrNull(one.joinedAt),
      leftAt: isoOrNull(one.leftAt),
    })),
    startedAt: iso(row.startedAt),
    answeredAt: isoOrNull(row.answeredAt),
    endedAt: isoOrNull(row.endedAt),
    endReason: row.endReason ?? null,
    ringExpiresAt: isoOrNull(row.ringExpiresAt),
  };
}

/**
 * A status as ONE device receives it: the ciphertext, and the key sealed to
 * that device. `sealedKey` is `null` for the author's own listing, which is
 * the one case where the reader already holds the key — and `null` rather than
 * omitted, as everywhere else here.
 */
export function toStatus(row: StatusRow, sealedKey: string | null): Status {
  return {
    id: row.id,
    authorAccountId: row.authorAccountId,
    authorInstanceId: row.authorInstanceId,
    payload: row.payload.toString('base64'),
    nonce: row.nonce.toString('base64'),
    sha256: row.sha256,
    sealedKey,
    signature: row.signature,
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
  };
}

export function toConversationEvent(row: EventReadRow): ConversationEvent {
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    kind: row.kind,
    epoch: row.epoch,
    senderAccountId: row.senderAccountId,
    senderInstanceId: row.senderInstanceId,
    payload: Buffer.from(row.payload).toString('base64'),
    createdAt: iso(row.createdAt),
  };
}

export function toConversationSummary(
  conversation: ConversationRow,
  members: readonly MemberRow[],
  leaves: readonly LeafRow[],
  viewerInstanceId: string,
): ConversationSummary {
  const mine = leaves.find((leaf) => leaf.instanceId === viewerInstanceId);
  return {
    id: conversation.id,
    kind: conversation.kind,
    appId: conversation.appId,
    mlsGroupId: conversation.mlsGroupId,
    epoch: conversation.currentEpoch,
    lastSeq: conversation.lastSeq,
    members: members.map((member) => ({
      accountId: member.accountId,
      role: member.role,
      state: member.state,
      joinedAt: iso(member.joinedAt),
      inbox: member.inbox,
    })),
    leaves: leaves.map((leaf) => ({
      instanceId: leaf.instanceId,
      accountId: leaf.accountId,
      state: leaf.state,
      addedEpoch: leaf.addedEpoch,
    })),
    myLeafState: mine ? mine.state : null,
    createdByAccountId: conversation.createdByAccountId,
    createdAt: iso(conversation.createdAt),
  };
}
