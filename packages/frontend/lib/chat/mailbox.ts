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
  | { type: 'message'; id: string; event: string };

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
