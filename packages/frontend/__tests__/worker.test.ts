import { afterEach, describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';

// The web Worker (deploy/web/worker.mjs) merges allo.you's document parts from the API into the Expo build's page. It once asked
// with `redirect: 'error'`, which Cloudflare Workers reject without the `fetch_redirect_error` flag: the throw was swallowed and
// every page (the home, robots.txt) fell back to the noindex shell. `workers` below refuses the same values Workers refuse.

const workerUrl = resolve(import.meta.dir, '../../../deploy/web/worker.mjs');
const shell =
  '<!doctype html><html lang="en"><head><title>Allo</title></head><body><div id="root"></div></body></html>';
const home = {
  document: 'page',
  lang: 'en',
  head: '<title>Allo - Chat</title><link rel="canonical" href="https://allo.you/">',
  body: '<main data-allo-page><h1>Welcome to Allo</h1><footer><a href="https://mention.org/">Mention</a> <a href="https://oxy.so/">Built by Oxy</a></footer></main>',
};
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function api(answer: (url: URL) => Response) {
  const requests: { url: URL; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: URL | string, init: RequestInit = {}) => {
    if (init.redirect !== undefined && !['follow', 'manual'].includes(init.redirect))
      throw new TypeError(`Invalid redirect value. Use "follow" or "manual".`);
    const url = new URL(String(input));
    requests.push({ url, init });
    return answer(url);
  }) as typeof fetch;
  return requests;
}

async function get(path: string) {
  const worker = (await import(workerUrl)).default as {
    fetch(request: Request, env: unknown): Promise<Response>;
  };
  const ASSETS = {
    fetch: async () =>
      new Response(shell, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  };
  return worker.fetch(
    new Request('https://allo.you' + path, {
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/126 Safari/537.36' },
    }),
    { ASSETS },
  );
}

const parts = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/vnd.bloom.document+json; charset=utf-8' },
  });

describe('the web Worker content security policy', () => {
  it('lets the page load its own web app manifest and keeps default-src closed', async () => {
    api(() => parts(home));
    const policy = (await get('/')).headers.get('content-security-policy') ?? '';
    const directives = policy.split('; ');
    expect(directives).toContain("default-src 'none'");
    expect(directives).toContain("manifest-src 'self'");
  });
});

describe('the web Worker serves the home from the API', () => {
  it('prerenders the home with the ecosystem footer, indexable and without nofollow', async () => {
    const requests = api(() => parts(home));
    const answer = await get('/');
    const html = await answer.text();
    expect(answer.status).toBe(200);
    expect(answer.headers.get('x-robots-tag')).toBeNull();
    expect(html).toContain('<a href="https://mention.org/">Mention</a>');
    expect(html).toContain('<a href="https://oxy.so/">Built by Oxy</a>');
    expect(html).not.toContain('nofollow');
    expect(html).not.toContain('content="noindex"');
    expect(html).toContain('rel="canonical" href="https://allo.you/"');
    expect(html).toContain('<div id="root">');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.href).toBe('https://api.allo.you/');
    expect(requests[0]?.init.redirect).toBe('manual');
  });

  it('relays robots.txt and the sitemap, and asks for them the way Workers allow', async () => {
    api((url) =>
      url.pathname === '/robots.txt'
        ? new Response('User-agent: *\n', { headers: { 'content-type': 'text/plain' } })
        : new Response('<urlset/>', { headers: { 'content-type': 'application/xml' } }),
    );
    expect((await get('/robots.txt')).status).toBe(200);
    expect((await get('/sitemap.xml')).status).toBe(200);
  });

  it('keeps the noindex shell only when the API cannot answer, and never follows a redirect', async () => {
    api(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }));
    const redirected = await get('/');
    expect(redirected.status).toBe(200);
    expect(redirected.headers.get('x-robots-tag')).toBe('noindex');
    expect(await redirected.text()).toContain('<meta name="robots" content="noindex">');
    expect((await get('/robots.txt')).status).toBe(503);
  });
});
