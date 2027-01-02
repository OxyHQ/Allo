import type { Conversation, Message } from './record';

// Keep the deployed allo.inbox.folders schema. Preferences contain only
// conversation and event identifiers and indexes into this built-in palette.
export const groupMarks = ['🎉', '🏡', '🥐', '📚', '🎧', '🌱'];
export type Folders = {
  pinned: string[];
  archived: string[];
  marks: Record<string, number>;
  quiet: Record<string, boolean>;
  messagePins: Record<string, string>;
};
export type FolderAction =
  | { type: 'archive' | 'pin' | 'quiet' | 'remove'; id: string }
  | { type: 'mark'; id: string; index: number }
  | { type: 'message'; id: string; event: string; expected?: string };

export function readFolders(serialized: string | null): Folders {
  const value = serialized ? JSON.parse(serialized) : {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid_folders');
  const list = (data: unknown): string[] => {
    if (data == null) return [];
    if (!Array.isArray(data) || data.some((item) => typeof item !== 'string'))
      throw new Error('invalid_folders');
    return [...new Set(data)];
  };
  function object<T>(data: unknown, check: (item: unknown) => boolean): Record<string, T> {
    if (data == null) return {};
    if (
      typeof data !== 'object' ||
      Array.isArray(data) ||
      Object.values(data).some((item) => !check(item))
    )
      throw new Error('invalid_folders');
    return { ...data };
  }
  return {
    ...value,
    pinned: list(value.pinned),
    archived: list(value.archived),
    marks: object<number>(value.marks, Number.isInteger),
    quiet: object<boolean>(value.quiet, (item) => typeof item === 'boolean'),
    messagePins: object<string>(value.messagePins, (item) => typeof item === 'string'),
  };
}

export function editFolders(value: Folders, action: FolderAction): Folders {
  const { id } = action;
  if (!id || ['__proto__', 'prototype', 'constructor'].includes(id))
    throw new Error('invalid_room');
  const next = { ...value };
  const drop = (ids: string[]) => ids.filter((key) => key !== id);
  if (action.type === 'pin' || action.type === 'archive' || action.type === 'remove') {
    next.pinned = drop(value.pinned);
    next.archived = drop(value.archived);
    if (action.type === 'pin' && !value.pinned.includes(id)) next.pinned.unshift(id);
    if (action.type === 'archive' && !value.archived.includes(id)) next.archived.push(id);
  }
  if (action.type === 'quiet' || action.type === 'remove') {
    next.quiet = { ...value.quiet };
    if (action.type === 'quiet' && !value.quiet[id]) next.quiet[id] = true;
    else delete next.quiet[id];
  }
  if (action.type === 'mark' || action.type === 'remove') {
    next.marks = { ...value.marks };
    if (action.type === 'mark' && groupMarks[action.index] && value.marks[id] !== action.index)
      next.marks[id] = action.index;
    else delete next.marks[id];
  }
  if (action.type === 'message' || action.type === 'remove') {
    if (
      action.type === 'message' &&
      'expected' in action &&
      action.expected !== value.messagePins[id]
    )
      return value;
    next.messagePins = { ...value.messagePins };
    if (action.type === 'message' && action.event && action.event !== value.messagePins[id])
      next.messagePins[id] = action.event;
    else delete next.messagePins[id];
  }
  return next;
}

export function folded(text: string) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

export function inFolder(rows: Conversation[], folders: Folders, which: string) {
  const archive = new Set(folders.archived);
  const pinned = new Set(folders.pinned);
  return rows
    .filter((row) => {
      if (row.channelId) return false;
      if (row.request || which === 'requests') return row.request && which === 'requests';
      if (archive.has(row.id) !== (which === 'archived')) return false;
      if (which === 'groups' && !row.group) return false;
      return which !== 'unread' || row.unread > 0;
    })
    .sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
}

/** A deep link can identify an existing room or a person with no room yet.
 * Only the latter needs an additional directory lookup. usePeople batches
 * and deduplicates accounts across rooms. */
export function mailboxAccounts(rooms: readonly Conversation[], target?: string) {
  const ids = rooms.flatMap((room) => (room.group ? room.members : [room.peer]));
  if (
    target &&
    !rooms.some((room) => room.id === target || (!room.group && room.peer === target))
  ) {
    ids.push(target);
  }
  return ids;
}

export function matchingRooms(
  rows: Conversation[],
  messages: Message[],
  query: string,
  person: (id: string) => string,
) {
  const phrase = folded(query);
  const matches = new Set<string>();
  if (!phrase) return matches;
  const ids = new Set(rows.map((row) => row.id));
  for (const row of rows) {
    if (
      folded(row.name).includes(phrase) ||
      (row.group ? row.members : [row.peer]).some((id) => folded(person(id)).includes(phrase))
    )
      matches.add(row.id);
  }
  for (const message of messages) {
    if (!ids.has(message.conversationId) || matches.has(message.conversationId)) continue;
    if (
      folded(message.text).includes(phrase) ||
      folded(message.attachment?.name ?? '').includes(phrase)
    )
      matches.add(message.conversationId);
  }
  return matches;
}

// The wide root may display a previously read room. Never pick an unread
// conversation or request, and don't switch composers if the inbox reorders.
export function previewRoom(
  rows: readonly Conversation[],
  folders: Folders,
  previous: string | undefined,
  composing: (id: string) => boolean,
) {
  const eligible = (room: Conversation) =>
    !room.request && !room.channelId && !folders.archived.includes(room.id);
  const held = previous && rows.find((row) => row.id === previous);
  if (held) return eligible(held) && (!held.unread || composing(held.id)) ? held : undefined;
  return rows.find((room) => eligible(room) && !room.unread);
}

export function inboxSections(
  rows: Conversation[],
  folders: Folders,
  folder: string,
  query: string,
) {
  if (folder !== 'all' || folded(query)) return { favorites: [], rows };
  const rooms = new Map(rows.map((row) => [row.id, row]));
  const favorites: Conversation[] = [];
  for (const id of folders.pinned) {
    const room = rooms.get(id);
    if (!room) continue;
    favorites.push(room);
    rooms.delete(id);
  }
  return { favorites, rows: [...rooms.values()] };
}

export function groupTitle(
  room: Conversation,
  account: string | undefined,
  person: (id: string) => string,
  fallback: string,
) {
  if (room.name.trim()) return room.name;
  const others = room.members.filter((id) => id !== account);
  if (!others.length) return fallback;
  const names = others
    .slice(0, 3)
    .map((id) => person(id))
    .join(', ');
  return others.length > 3 ? `${names} +${others.length - 3}` : names;
}
