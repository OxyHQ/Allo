import { expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getStateFromPath } from 'expo-router/build/fork/getStateFromPath';
import { redirectSystemPath } from '../app/+native-intent';
import {
  callLinks,
  channelLinks,
  chatPath,
  directLinks,
  draft,
  inboxLinks,
  messageLinks,
  notificationLink,
  recipients,
  shareLinks,
} from '../lib/links';

it('keeps each public, authenticated and notification route reachable', () => {
  for (const name of [
    'index',
    'share',
    'c/[id]/index',
    'c/[id]/[messageId]',
    'channels',
    'ch/[handle]/index',
    'ch/[handle]/[postId]',
    'settings/index',
    'settings/[page]',
    'plus',
    'team/[source]/[ref]',
  ]) {
    expect(existsSync(resolve(import.meta.dir, '../app', name + '.tsx'))).toBe(true);
  }
});
it('routes a single account and preserves composed text while rejecting path injection', () => {
  expect(directLinks('  user-id  ', ' Hi & you? +\n#2 ')).toEqual({
    web: 'https://allo.you/c/user-id?text=Hi%20%26%20you%3F%20%2B%0A%232',
    app: 'allo://c/user-id?text=Hi%20%26%20you%3F%20%2B%0A%232',
  });
  expect(directLinks('user_01')?.web).toBe('https://allo.you/c/user_01');
  for (const id of ['', '../other', 'a/b', 'account?x', 'a@b', 'user%2Fadmin', 'me,other'])
    expect(directLinks(id)).toBeNull();
  expect(chatPath('pending:abc')).toEqual({ pathname: '/c/[id]', params: { id: 'abc' } });
  expect(chatPath('pending:')).toBe('/');
});
it('opens only bounded, deduplicated draft selections and never silently sends', () => {
  expect(shareLinks('Link 🔒', ['one', ' two ', 'one', '//x', 'bad,user'])).toEqual({
    app: 'allo://share?text=Link%20%F0%9F%94%92&to=one,two',
    web: 'https://allo.you/share?text=Link%20%F0%9F%94%92&to=one,two',
  });
  expect(shareLinks('    ')).toBeNull();
  expect(shareLinks('a')?.app).toBe('allo://share?text=a');
  expect(recipients(['unexpected'])).toEqual([]);
  expect(recipients('a, b,a, c, invalid?')).toEqual(['a', 'b', 'c']);
  expect(
    recipients(Array.from({ length: 42 }, (_, index) => String(index)).join(',')),
  ).toHaveLength(20);
  expect(draft('🔒'.repeat(5000))).toEqual('🔒'.repeat(4096));
  expect(draft(['a', 'b'])).toBe('');
});
it('accepts only app routes in push payloads', () => {
  expect(notificationLink({ conversationId: 'chat', eventId: 'event' })).toEqual({
    pathname: '/c/[id]/[messageId]',
    params: { id: 'chat', messageId: 'event' },
  });
  expect(notificationLink({ kind: 'channel_post', handle: 'oasis', postId: 'post' })).toEqual({
    pathname: '/ch/[handle]/[postId]',
    params: { handle: 'oasis', postId: 'post' },
  });
  expect(notificationLink({ kind: 'channel_post', handle: '@Lago', postId: 'item' })).toEqual({
    pathname: '/ch/[handle]/[postId]',
    params: { handle: 'lago', postId: 'item' },
  });
  expect(notificationLink({ kind: 'channel_post', handle: 'x', postId: 'item' })).toBeNull();
  expect(notificationLink({ conversationId: '../oops' })).toBeNull();
  expect(notificationLink({ url: 'https://evil.invalid/' })).toBeNull();
});

it('keeps inbox, message and channel destinations on the same host and routes', () => {
  expect(inboxLinks).toEqual({ web: 'https://allo.you/', app: 'allo://' });
  expect(messageLinks(' chat_1 ', ' event-2 ')).toEqual({
    web: 'https://allo.you/c/chat_1/event-2',
    app: 'allo://c/chat_1/event-2',
  });
  expect(channelLinks(' @Lago ')).toEqual({
    web: 'https://allo.you/ch/lago',
    app: 'allo://ch/lago',
  });
  expect(channelLinks('ABC_123', ' test-post ')).toEqual({
    web: 'https://allo.you/ch/abc_123/test-post',
    app: 'allo://ch/abc_123/test-post',
  });
  for (const bad of ['', ' ', 'a/b', 'a?x', '../post', 'hello%2Fpost', 'a#b']) {
    expect(messageLinks('thread', bad)).toBeNull();
    expect(messageLinks(bad, 'message')).toBeNull();
    expect(channelLinks('lago', bad)).toBeNull();
  }
  for (const bad of ['', 'ab', 'a-b', 'a/b', 'a?b', '@@lago', 'a'.repeat(33)])
    expect(channelLinks(bad)).toBeNull();
  expect(channelLinks('lago', 'short')).toBeNull();
  expect(channelLinks('lago', 'p'.repeat(65))).toBeNull();
  for (const id of ['p'.repeat(8), 'p'.repeat(64)])
    expect(channelLinks('lago', id)?.web).toBe('https://allo.you/ch/lago/' + id);
  expect(channelLinks('a'.repeat(32))?.app).toBe('allo://ch/' + 'a'.repeat(32));
});

it('accepts missing external IDs and preserves Unicode drafts at the code point limit', () => {
  expect(directLinks()).toBeNull();
  expect(directLinks(null)).toBeNull();
  const malformed = ' \ud800A 🎥\udfff + & \n🔒 ';
  const repaired = '�A 🎥� + & \n🔒';
  expect(draft(malformed)).toBe(repaired);
  for (const pair of [directLinks('guest', malformed), shareLinks(malformed)]) {
    expect(new URL(pair!.web).searchParams.get('text')).toBe(repaired);
    expect(new URL(pair!.app).searchParams.get('text')).toBe(repaired);
  }
  const ids = Array.from({ length: 23 }, (_, i) => String(i));
  const share = shareLinks('🎥'.repeat(4097), ['0', '1', '../bad', ...ids]);
  const params = new URL(share!.web).searchParams;
  expect(params.get('text')).toBe('🎥'.repeat(4096));
  expect(recipients(params.get('to'))).toEqual(ids.slice(0, 20));
});

it('routes drafts once on initial launch and subsequent native opens', () => {
  const screens = { share: 'share', 'c/[id]/index': 'c/:id' };
  for (const initial of [true, false]) {
    for (const text of [
      'Hi & you? +\n#2',
      'https://mention.org/p/p1?a=1&b=2#details',
      'Keep %20 and %26 literal 🎥',
      'Hello&to=other',
      '🔒'.repeat(4096),
    ]) {
      const share = shareLinks(text, ['ada_1', 'luz-2'])!;
      const chat = directLinks('ada_1', text)!;
      for (const pair of [share, chat]) {
        const path = redirectSystemPath({ path: pair.app, initial });
        expect(path).toBe(pair.web.slice('https://allo.you'.length));
        const route = getStateFromPath(path, { screens })?.routes.at(-1);
        expect(route?.params).toEqual(
          pair === share ? { text, to: 'ada_1,luz-2' } : { id: 'ada_1', text },
        );
      }
    }
  }
});

it('preserves recipient boundaries and leaves unrelated links to Expo', () => {
  const path = redirectSystemPath({
    path: 'allo:///share?to=ada&text=%26to%3Dbob',
    initial: false,
  });
  expect(path).toBe('/share?to=ada&text=%26to%3Dbob');
  const route = getStateFromPath(path, { screens: { share: 'share' } })?.routes.at(-1);
  expect(route?.params).toEqual({ to: 'ada', text: '&to=bob' });
  for (const input of [
    'allo://',
    'allo://c/ada',
    'allo://c/foo/event?text=hello',
    'allo://ch/lago/test-post',
    'allo://settings',
    'allo://share@example.invalid?text=hello',
    'allo://c/../settings?text=hello',
    'allo://c/a%2Fb?text=hello',
    'https://allo.you/share?text=one%26two',
    'example://share?text=hi',
    '/share?text=one%26two',
    '',
  ]) {
    expect(redirectSystemPath({ path: input, initial: true })).toBe(input);
  }
});

it('preserves the requested call mode for confirmation and refuses ambiguous destinations', () => {
  expect(callLinks('room_1', 'video')?.web).toBe('https://allo.you/c/room_1?call=video');
  expect(callLinks('room_1', 'voice')?.web).toBe('https://allo.you/c/room_1?call=voice');
  expect(callLinks('../settings', 'voice')).toBeNull();
  expect(callLinks('room_1?call=video', 'voice')).toBeNull();
  expect(callLinks('room_1', 'other' as 'video')).toBeNull();
});
