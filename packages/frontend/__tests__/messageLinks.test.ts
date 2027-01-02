import { describe, expect, it } from 'bun:test';
import { messageHref } from '../lib/chat/messageLinks';

describe('links in messages and channel posts', () => {
  it('uses web links only, preserving query, fragment and nested link text', () => {
    expect(messageHref('https://example.org/photo?id=7%2F6&x=a+b#part', '(')).toBe(
      'https://example.org/photo?id=7%2F6&x=a+b#part',
    );
    expect(messageHref('www.example.org/page', '\n')).toBe('https://www.example.org/page');
    expect(messageHref('http://example.org', ' ')).toBe('http://example.org/');
    expect(messageHref('https://example.org/path?url=https://another.example/')).toBe(
      'https://example.org/path?url=https://another.example/',
    );
  });

  it('keeps unsafe, incomplete or disguised destinations as unlinked text', () => {
    for (const value of [
      '',
      'javascript:alert(1)',
      'data:text/html,hello',
      '//example.org',
      'mailto:someone@example.org',
      'file:///notes',
      'allo://share',
      'https:////example.org',
      'https://',
      'http://?bad',
      'http://#bad',
      'https://example.org\\@other.org',
      'https://@example.org',
      'https://alice:secret@example.org',
      'www.example.org@other.org',
      'https://exam\tple.org',
      'http://example.org/\u0000x',
      'https://example.org/\u202Etxt',
      'https://[a',
      'https://bad host',
    ])
      expect(messageHref(value)).toBeUndefined();
    for (const previous of [':', '@', '/', 'a', '\\', '.'])
      expect(messageHref('https://example.org', previous)).toBeUndefined();
  });
});
