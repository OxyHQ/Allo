import { describe, expect, it } from 'bun:test';
import type { Attachment, Message, Reaction } from '../lib/chat/record';
import {
  buildTimeline,
  incomingSince,
  messageForSound,
  excerpt,
  matchingTurns,
  replyText,
  searchResult,
  retainedSelection,
  selectionText,
  threadClock,
  turnPreview,
  turnText,
  TurnArrivals,
} from '../lib/chat/timeline';

const today = new Date(2026, 4, 26, 11);
const start = today.getTime();
const clock = threadClock('en-US', 'Today', 'Yesterday');
const message = (id: string, sender: string, seconds: number, text = id): Message => ({
  id,
  sender,
  at: start + seconds * 1000,
  text,
  pending: false,
  conversationId: 'room',
});
const build = (messages: Message[], reactions: Reaction[] = []) =>
  buildTimeline(messages, reactions, 'room', 'me', clock, today).reverse();

describe('Bloom conversation runs', () => {
  it('joins only adjacent turns by the same author through the three minute boundary', () => {
    const rows = build([
      message('a', 'me', 0),
      message('b', 'me', 2),
      message('c', 'me', 182),
      message('d', 'me', 363),
      message('e', 'alex', 364),
      message('f', 'eva', 365),
      message('g', 'eva', 365),
      message('h', 'eva', 3965),
    ]);
    expect(rows.map((row) => row.position)).toEqual([
      'first',
      'middle',
      'last',
      'single',
      'single',
      'first',
      'last',
      'single',
    ]);
    expect(rows.filter((row) => row.stamp).map((row) => row.message.id)).toEqual(['a', 'h']);
    expect(rows[0].stamp).toContain('Today');
    expect(rows[7].stamp).toContain('12:06');
  });
  it('breaks at local midnight even when the two messages are seconds apart', () => {
    const midnight = new Date(2026, 4, 26).getTime();
    const turns = build([
      { ...message('a', 'you', 0), at: midnight - 1000 },
      { ...message('b', 'you', 0), at: midnight },
    ]);
    expect(turns.map((turn) => turn.position)).toEqual(['single', 'single']);
    expect(turns[0].stamp).toContain('Yesterday');
    expect(turns[1].stamp).toContain('Today');
  });
  it('isolates rooms, indexes counts and marks the reader only on their reaction', () => {
    const mark = { conversationId: 'room', messageId: '1', account: 'me', key: '❤️' };
    const result = build(
      [message('1', 'alex', 0), { ...message('2', 'alex', 1), conversationId: 'private' }],
      [
        mark,
        { ...mark, account: 'alex' },
        { ...mark, account: 'eva', key: '🎉' },
        { ...mark, conversationId: 'private' },
      ],
    );
    expect(result).toHaveLength(1);
    expect(result[0].reactions).toEqual([
      { emoji: '❤️', count: 2, mine: true },
      { emoji: '🎉', count: 1, mine: false },
    ]);
  });
  it('never replays history, a remounted row, a reaction change or an old delivery', () => {
    const held = message('history', 'other', 0);
    const arrivals = new TurnArrivals([held], start);
    expect(arrivals.isNew(held, start + 15)).toBe(false);
    const fresh = message('fresh', 'me', 1);
    expect(arrivals.isNew(fresh, start + 1000)).toBe(true);
    arrivals.commit(fresh);
    expect(arrivals.isNew({ ...fresh }, start + 1100)).toBe(false);
    expect(arrivals.isNew(message('late', 'other', 1), start + 1901)).toBe(false);
    expect(arrivals.isNew(message('before', 'me', -1), start)).toBe(false);
    expect(arrivals.isNew(message('future', 'me', 10), start)).toBe(false);
  });
});

describe('Replies, search and forwarding', () => {
  it('roundtrips the plain text contract for words, attachments and blank lines', () => {
    const text = replyText('  a\n\nb  ', 'one\ntwo');
    expect(text).toBe('> one two\n\na\n\nb');
    expect(turnText(text)).toEqual({ quote: 'one two', body: 'a\n\nb' });
    expect(turnText(replyText('', 'attachment'), true)).toEqual({ quote: 'attachment', body: '' });
    for (const ordinary of [
      '> markdown',
      '> two\nlines\n\nrest',
      '> \n\nempty',
      `> ${'a'.repeat(241)}\n\ntext`,
    ]) {
      expect(turnText(ordinary)).toEqual({ quote: '', body: ordinary });
    }
    expect(excerpt('🎉'.repeat(241))).toBe('🎉'.repeat(240));
  });
  it('uses the original turn order and excludes words attributed to other people', () => {
    const one = message('1', 'eva', 0, '> quoted\n\nfirst');
    const two = message('2', 'me', 2, 'second');
    const marked = new Set(['2', '1']);
    const forward = (messages: Message[]) => selectionText(messages, marked, true, () => '');
    expect(turnPreview(one)).toBe('first');
    expect(forward([one, two])).toBe('first\nsecond');
    expect(forward([one])).toBe('');
    expect(forward([one, { ...two, pending: true }])).toBe('');
    expect(forward([one, { ...two, attachment: { name: 'a' } as Attachment }])).toBe('');
    expect(selectionText([one, { ...two, pending: true }], marked, false, () => '')).toBe(
      'first\nsecond',
    );
  });
  it('finds text or filenames without regrouping adjacent messages and wraps at the ends', () => {
    const messages = [
      message('a', 'eva', 0, 'París'),
      message('b', 'alex', 1, '...'),
      { ...message('c', 'eva', 2), attachment: { name: 'PARIS.jpg' } as Attachment },
    ];
    const matches = matchingTurns(messages, 'paRIS', () => '');
    expect(matches).toEqual(['a', 'c']);
    expect(searchResult(matches, undefined, 0)).toBe('c');
    expect(searchResult(matches, 'c', 1)).toBe('a');
    expect(searchResult(matches, 'a', -1)).toBe('c');
    expect(searchResult([], undefined, 1)).toBeUndefined();
    expect(build(messages).map((row) => row.position)).toEqual(['single', 'single', 'single']);
  });
});

it('plays a cue only for a new delivery after the first ready snapshot', () => {
  const sent = message('out', 'me', 0);
  const received = message('in', 'alex', 1);
  const now = start + 1000;
  expect(messageForSound(undefined, [sent], now)).toBeUndefined();
  expect(messageForSound([], [sent], now)).toBe(sent);
  expect(messageForSound([sent], [sent, received], now)).toBe(received);
  expect(messageForSound([sent], [{ ...sent, text: 'edit' }], now)).toBeUndefined();
  expect(messageForSound([sent, received], [sent], now)).toBeUndefined();
  expect(messageForSound([], [{ ...sent, pending: true }], now)).toBeUndefined();
  expect(messageForSound([], [sent], start + 30001)).toBeUndefined();
  expect(messageForSound([], [sent], start - 30001)).toBeUndefined();
  expect(messageForSound([sent], [], now)).toBeUndefined();
});

it('announces only incoming turns since leaving the bottom, not a pending or edited row', () => {
  const turns = build([
    message('history', 'alex', 0),
    message('anchor', 'me', 1),
    message('one', 'alex', 2),
    message('out', 'me', 3),
    { ...message('pending', 'alex', 4), pending: true },
    message('two', 'sam', 5),
  ]).reverse();
  expect(incomingSince(turns, 'anchor', 'me')).toBe(2);
  expect(incomingSince(turns, 'two', 'me')).toBe(0);
  expect(incomingSince(turns, undefined, 'me')).toBe(0);
  expect(incomingSince(turns.slice(0, 4), 'anchor', 'me')).toBe(2);
});

it('drops removed rows without reselecting them on later refresh', () => {
  const history = [message('first', 'sam', 0), message('last', 'me', 1)];
  const original = new Set(['first', 'last']);
  expect(retainedSelection(history, original)).toBe(original);
  const left = retainedSelection(history.slice(0, 1), original);
  expect([...left]).toEqual(['first']);
  expect(selectionText(history, left, false, () => '')).toBe('first');
  expect(retainedSelection(history, left)).toBe(left);
  expect(retainedSelection([], left).size).toBe(0);
  expect(original.size).toBe(2);
});
