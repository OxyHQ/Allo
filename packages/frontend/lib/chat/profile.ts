import type { Attachment, Conversation, Message } from './record';
import { validId } from '../links';
import { isPhoto } from '../files/photos';
import { turnText } from './timeline';

export type ProfileTarget = { kind: 'person' | 'group'; id: string };

export function profileFor(row: Conversation): ProfileTarget {
  return row.group ? { kind: 'group', id: row.id } : { kind: 'person', id: row.peer };
}

/** Revisiting an ancestor unwinds the inspector instead of building a cycle. */
export function visitProfile(path: ProfileTarget[], next: ProfileTarget) {
  const previous = path.findIndex((item) => item.kind === next.kind && item.id === next.id);
  return previous < 0 ? [...path, next] : path.slice(0, previous + 1);
}

/** Never infer a conversation from a group participant or create one on inspection. */
export function directRoom(rooms: readonly Conversation[], peer: string) {
  return rooms.find((room) => !room.group && !room.channelId && room.peer === peer);
}

export function profileRoom(rooms: readonly Conversation[], target: ProfileTarget) {
  if (target.kind === 'person') return directRoom(rooms, target.id);
  return rooms.find(
    (room) => room.id === target.id && room.group && !room.channelId && !room.request,
  );
}

/** Only follow links through a roster that still contains the person. */
export function visibleTrail(
  rooms: readonly Conversation[],
  root: Conversation,
  path: ProfileTarget[],
) {
  if (root.request || root.channelId) return path.slice(0, 1);
  for (let i = 1; i < path.length; i++) {
    const previous = path[i - 1];
    const next = path[i];
    const group = previous.kind === 'group' ? previous : next;
    const person = previous.kind === 'person' ? previous : next;
    if (
      group.kind !== 'group' ||
      person.kind !== 'person' ||
      !profileRoom(rooms, group)?.members.includes(person.id)
    ) {
      return path.slice(0, i);
    }
  }
  return path;
}

export function groupsInCommon(rooms: readonly Conversation[], peer: string) {
  return rooms.filter(
    (room) => room.group && !room.request && !room.channelId && room.members.includes(peer),
  );
}

export function otherMembers(row: Conversation, account: string) {
  return row.members.filter((member) => member !== account);
}

/** Parse only explicit web URLs. The host, label and destination come from the same URL. */
export function sharedLinks(captions: readonly { event: string; text: string }[]) {
  const seen = new Map<string, { url: URL; event: string }>();
  for (const { text, event } of captions) {
    for (const match of text.matchAll(/(?:^|[\s([<{"'“])(https?:\/\/[^\s<>"“”]+)/gi)) {
      let value = match[1].replace(/[.,;:!?\]}'»。！？、]+$/u, '');
      if (value.endsWith(')') && !value.includes('(')) value = value.slice(0, -1);
      if (/\\|^https?:\/\/[/?#]|^https?:\/\/[^/?#]*@/i.test(value)) continue;
      try {
        const url = new URL(value);
        if (url.hostname && !url.username && !url.password && !seen.has(url.href)) {
          seen.set(url.href, { url, event });
        }
      } catch {
        // Incomplete links are ordinary chat text.
      }
    }
  }
  return [...seen.values()];
}

export type SharedFile = { event: string; file: Attachment };

/** The device already holds these events. No attachment is opened to populate a profile. */
export function profileHistory(room: Conversation | undefined, messages: readonly Message[]) {
  const photos: SharedFile[] = [];
  const files: SharedFile[] = [];
  const captions: { event: string; text: string }[] = [];
  if (room?.id && !room.request && !room.channelId) {
    const history = messages
      .filter((m) => m.conversationId === room.id && !m.pending && validId(m.id))
      .sort((a, b) => b.at - a.at);
    for (const item of history) {
      if (item.attachment?.id) {
        const section = isPhoto(item.attachment) ? photos : files;
        section.push({ event: item.id, file: item.attachment });
      }
      if (item.text.includes('://'))
        captions.push({ event: item.id, text: turnText(item.text, !!item.attachment).body });
    }
  }
  return { photos, files, links: sharedLinks(captions) };
}
