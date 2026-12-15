/**
 * No setting silently becomes production: a configured Oxy API URL that does not parse stops the boot, and production
 * admits no `localhost` origin (a debug build talks to a local backend, never to production).
 */
import { describe, expect, it } from 'bun:test';
import { OXY_API_URL } from '@oxy.so/core';
import { readOxyApiUrl } from '../../config/oxyApiUrl';
import { DEV_WEB_ORIGINS, deviceWebOrigins } from '../../config/firstPartyDevices';

describe('readOxyApiUrl', () => {
  it("is Oxy's production API only when nothing is configured", () => {
    expect(readOxyApiUrl({})).toBe(OXY_API_URL);
    expect(readOxyApiUrl({ OXY_API_URL: '' })).toBe(OXY_API_URL);
    expect(readOxyApiUrl({ OXY_API_URL: '  ' })).toBe(OXY_API_URL);
  });

  it('keeps a configured URL as it is', () => {
    expect(readOxyApiUrl({ OXY_API_URL: 'http://127.0.0.1:3001' })).toBe('http://127.0.0.1:3001');
    expect(readOxyApiUrl({ OXY_API_URL: 'https://api.staging.oxy.so' })).toBe(
      'https://api.staging.oxy.so',
    );
  });

  it('refuses, naming it, a configured value that is not an http(s) URL', () => {
    expect(() => readOxyApiUrl({ OXY_API_URL: 'api.oxy.so' })).toThrow('"api.oxy.so"');
    expect(() => readOxyApiUrl({ OXY_API_URL: 'http://127.0.0.1:65536' })).toThrow('65536');
    expect(() => readOxyApiUrl({ OXY_API_URL: 'ftp://api.oxy.so' })).toThrow('http(s)');
  });
});

describe('deviceWebOrigins', () => {
  it('lists no localhost in production', () => {
    const production = deviceWebOrigins({ NODE_ENV: 'production' });
    expect(production).toEqual(['https://allo.you', 'https://mention.org']);
    expect(production.some((origin) => origin.includes('localhost'))).toBe(false);
  });

  it("adds this machine's dev servers outside production", () => {
    for (const env of [{ NODE_ENV: 'development' }, { NODE_ENV: 'test' }, {}]) {
      expect(deviceWebOrigins(env)).toEqual([
        'https://allo.you',
        'https://mention.org',
        ...DEV_WEB_ORIGINS,
      ]);
    }
  });
});
