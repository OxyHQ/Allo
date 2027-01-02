import type { MessagePosition, MessageReaction } from '@oxy.so/bloom/message-bubble';
import type { Message, Reaction } from './record';
import { folded } from './mailbox';

const groupWindow = 3 * 60_000;
const dateBreak = 60 * 60_000;
const excerptLength = 240;

export function excerpt(body: string) {
  return Array.from(body.trim().replace(/[\r\n]+/gu, ' '))
    .slice(0, excerptLength)
    .join('');
}

// Allo replies are plain text on the wire. Only interpret the one-line
// excerpt written by the clients. Preserve unrelated Markdown verbatim.
export function turnText(text: string, hasAttachment = false) {
  if (text.startsWith('> ')) {
    const end = text.indexOf('\n\n');
    if (end >= 0 || hasAttachment) {
      const quote = text.slice(2, end < 0 ? undefined : end);
      if (quote.trim() && !/[\r\n]/u.test(quote) && Array.from(quote).length <= excerptLength)
        return { quote, body: end < 0 ? '' : text.slice(end + 2) };
    }
  }
  return { quote: '', body: text };
}

export function replyText(text: string, quote: string) {
  const prefix = excerpt(quote);
  return (prefix ? `> ${prefix}\n\n${text.trim()}` : text).trim();
}

export function turnPreview(item: Message, fallback = '') {
  return turnText(item.text, Boolean(item.attachment)).body || item.attachment?.name || fallback;
}

/** A redacted message must not leave a hidden selection blocking the composer. */
export function retainedSelection(messages: readonly Message[], selected: Set<string>) {
  if (!selected.size) return selected;
  const kept = messages.filter((item) => selected.has(item.id));
  return kept.length === selected.size ? selected : new Set(kept.map((item) => item.id));
}

export function selectionText(
  messages: readonly Message[],
  ids: ReadonlySet<string>,
  forward: boolean,
  fallback: (item: Message) => string,
) {
  const selected = messages.filter((message) => ids.has(message.id));
  if (selected.length !== ids.size) return '';
  const lines: string[] = [];
  for (const item of selected) {
    if (forward && (item.pending || item.attachment || item.call)) return '';
    const content = turnPreview(item, fallback(item));
    if (!content.trim()) return '';
    lines.push(content);
  }
  return lines.join('\n');
}

export function matchingTurns(
  messages: readonly Message[],
  query: string,
  fallback: (message: Message) => string,
) {
  const term = folded(query);
  if (!term) return [];
  return messages
    .filter(
      (message) =>
        folded(message.text || fallback(message)).includes(term) ||
        folded(message.attachment?.name ?? '').includes(term),
    )
    .map((message) => message.id);
}

export function searchResult(matches: readonly string[], active: string | undefined, step: number) {
  if (!matches.length) return;
  const index = active ? matches.indexOf(active) : -1;
  return matches[
    index === -1 || !step ? matches.length - 1 : (index + step + matches.length) % matches.length
  ];
}

export function roomReactions(reactions: readonly Reaction[], room: string, account: string) {
  const grouped = new Map<string, Map<string, MessageReaction>>();
  for (const reaction of reactions) {
    if (reaction.conversationId !== room || !reaction.key) continue;
    let row = grouped.get(reaction.messageId);
    if (!row) {
      row = new Map();
      grouped.set(reaction.messageId, row);
    }
    const previous = row.get(reaction.key);
    row.set(reaction.key, {
      emoji: reaction.key,
      count: (previous?.count ?? 0) + 1,
      mine: previous?.mine || reaction.account === account,
    });
  }
  return grouped;
}

export type Turn = {
  message: Message;
  stamp?: string;
  position: MessagePosition;
  reactions: MessageReaction[];
};

export function threadClock(locale: string, today: string, yesterday: string) {
  const shortDate = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });
  const longDate = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
  return {
    time: (at: number) => time.format(at),
    stamp(date: Date, now: Date) {
      const prior = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      const day = date.toDateString();
      const label =
        day === now.toDateString()
          ? today
          : day === prior.toDateString()
            ? yesterday
            : (date.getFullYear() === now.getFullYear() ? shortDate : longDate).format(date);
      return `${label} ${time.format(date)}`;
    },
  };
}

// Keep transcript order for selection and search. Reverse only the final
// list for FlatList's inverted live edge. Separators always break a run.
export function buildTimeline(
  messages: readonly Message[],
  reactions: readonly Reaction[],
  room: string,
  account: string,
  clock: ReturnType<typeof threadClock>,
  now = new Date(),
) {
  const marks = roomReactions(reactions, room, account);
  const entries: Turn[] = [];
  let previousDate: Date | undefined;
  for (const message of messages) {
    if (message.conversationId !== room) continue;
    const previous = entries.at(-1);
    const date = new Date(message.at);
    const elapsed = previous ? message.at - previous.message.at : 0;
    const separator =
      !previousDate || date.toDateString() !== previousDate.toDateString() || elapsed >= dateBreak;
    const continued =
      !separator &&
      previous &&
      previous.message.sender === message.sender &&
      !previous.message.call &&
      !message.call &&
      elapsed >= 0 &&
      elapsed <= groupWindow;
    if (continued) previous.position = previous.position === 'single' ? 'first' : 'middle';
    entries.push({
      message,
      stamp: separator && Number.isFinite(date.getTime()) ? clock.stamp(date, now) : undefined,
      position: continued ? 'last' : 'single',
      reactions: Array.from(marks.get(message.id)?.values() ?? []),
    });
    previousDate = date;
  }
  return entries.reverse();
}

// The list is newest-first. Count only deliveries newer than the last row
// seen at the bottom, independently of unread state at the time of opening.
export function incomingSince(turns: readonly Turn[], anchor: string | undefined, account: string) {
  if (!anchor) return 0;
  let total = 0;
  for (const { message } of turns) {
    if (message.id === anchor) break;
    if (!message.pending && message.sender !== account) total++;
  }
  return total;
}

// Most updates keep the last message. Check that ID first so a reaction,
// edit or status change doesn't rebuild an index of the entire inbox.
export function messageForSound(
  previous: readonly Message[] | undefined,
  messages: readonly Message[],
  now: number,
) {
  const last = messages.at(-1);
  if (
    !previous ||
    !last ||
    last.pending ||
    previous.at(-1)?.id === last.id ||
    Math.abs(now - last.at) > 30_000 ||
    previous.some((row) => row.id === last.id)
  )
    return undefined;
  return last;
}

// Only genuinely new rows animate. Opening history, re-rendering a reaction,
// remounting a recycled cell or navigating back must never replay an arrival.
export class TurnArrivals {
  private seen: Set<string>;
  private played = new Set<string>();
  constructor(
    messages: readonly Message[],
    private openedAt = Date.now(),
  ) {
    this.seen = new Set(messages.map((item) => item.id));
  }
  isNew(message: Message, now = Date.now()) {
    return (
      !this.seen.has(message.id) &&
      !this.played.has(message.id) &&
      message.at >= this.openedAt &&
      message.at <= now &&
      now - message.at <= 900
    );
  }
  commit(message: Message) {
    if (this.played.size >= 256) this.played.clear();
    this.played.add(message.id);
  }
}
