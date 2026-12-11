import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The allo-frontend Worker (`packages/frontend/worker/index.js`), composed as it
// is deployed. `__tests__/appAssociation.test.ts` covers the `/.well-known`
// handler on its own.
const entry = '../packages/frontend/worker/index.js';

test('an asset response is returned untouched: status, headers and body', async () => {
  const worker = (await import(entry)).default;
  const response = new Response('asset', {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public,max-age=31536000,immutable',
    },
  });
  const request = new Request('https://allo.you/image.png?v=1');
  const seen: Request[] = [];
  const result = await worker.fetch(
    request,
    {
      ASSETS: {
        fetch: async (forwarded: Request) => {
          seen.push(forwarded);
          return response;
        },
      },
    },
    { waitUntil: () => {} },
  );
  expect(seen).toEqual([request]);
  expect(result).toBe(response);
  expect(result.status).toBe(200);
  expect(result.headers.get('Cache-Control')).toContain('immutable');
  expect(await result.text()).toBe('asset');
});

test('an asset failure propagates the original error', async () => {
  const worker = (await import(entry)).default;
  const error = new Error('asset failure');
  await expect(
    worker.fetch(
      new Request('https://allo.you/file.png'),
      {
        ASSETS: {
          fetch: async () => {
            throw error;
          },
        },
      },
      { waitUntil: () => {} },
    ),
  ).rejects.toBe(error);
});

// `/.well-known/*` is answered by the Worker itself (`worker/appAssociation.js`)
// and must never reach the assets binding. The Matrix delegation
// documents that used to be served from there were deleted with the Matrix stack
// (docs/adr/0001-clean-break-platform.md), so `/.well-known/matrix/*` is now a
// JSON 404 like every other unclaimed `/.well-known` path.
test('/.well-known is answered by the Worker as JSON and never reaches the asset binding', async () => {
  const worker = (await import(entry)).default;
  const cases: [string, number][] = [
    ['/.well-known/assetlinks.json', 200],
    ['/.well-known/matrix/server', 404],
    ['/.well-known/matrix/client', 404],
  ];
  for (const [path, status] of cases) {
    let assetCalls = 0;
    const result = await worker.fetch(
      new Request(`https://allo.you${path}`),
      {
        ASSETS: {
          fetch: async () => {
            assetCalls += 1;
            return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } });
          },
        },
      },
      { waitUntil: () => {} },
    );
    expect(assetCalls).toBe(0);
    expect(result.status).toBe(status);
    expect(result.headers.get('Content-Type')).toContain('application/json');
    JSON.parse(await result.text());
  }
});

// Pages, files and 404s (`worker/site.js`, `worker/home.js`).

const SHELL =
  '<!DOCTYPE html><html lang="en"><head><title>Allo</title><meta property="og:type" content="website"/><meta property="og:title" content="Allo"/></head><body><div id="root"><div>splash</div></div><script defer src="/entry.js"></script><script>globalThis.__EXPO_ROUTER_HYDRATE__=true;</script></body></html>';

const frontend = join(import.meta.dir, '../packages/frontend');
const publicFile = (name: string) => readFileSync(join(frontend, 'public', name), 'utf8');

/** The assets binding with `not_found_handling = "none"`: `/` is the shell, a miss is a 404. */
async function serve(path: string, files: Record<string, string> = {}, method = 'GET') {
  const worker = (await import(entry)).default;
  const all: Record<string, string> = { '/': SHELL, ...files };
  const response: Response = await worker.fetch(
    new Request(`https://allo.you${path}`, { method }),
    {
      ASSETS: {
        fetch: async (request: Request) => {
          const { pathname } = new URL(request.url);
          const body = all[pathname];
          if (body === undefined) return new Response(null, { status: 404 });
          const type = body.startsWith('<!') ? 'text/html; charset=utf-8' : 'text/plain';
          return new Response(body, { headers: { 'Content-Type': type, ETag: '"shell"' } });
        },
      },
    },
  );
  return { response, body: await response.text() };
}

test('the home page has its head, one h1, readable text and a canonical https URL', async () => {
  const { response, body } = await serve('/');
  expect(response.status).toBe(200);
  expect(response.headers.get('X-Robots-Tag')).toBeNull();
  expect(response.headers.get('ETag')).toBeNull();
  expect(body.match(/<h1>/g)).toHaveLength(1);
  expect(body.match(/<title>/g)).toHaveLength(1);
  expect(body).toContain('<title>Allo - Chat</title>');
  expect(body).toContain('<link data-rh="true" rel="canonical" href="https://allo.you/">');
  expect(body).not.toContain('http://allo.you');
  for (const name of ['description', 'twitter:title', 'twitter:description']) {
    expect(body.split(`name="${name}"`)).toHaveLength(2);
  }
  for (const property of ['og:type', 'og:title', 'og:url', 'og:description', 'og:site_name']) {
    expect(body.split(`property="${property}"`)).toHaveLength(2);
  }
  const text = (body.match(/<main[\s\S]*<\/main>/)?.[0] ?? '')
    .replace(/<style>[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  expect(text.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(150);
  const jsonLd = body.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1] ?? '';
  expect(JSON.parse(jsonLd)['@graph'].map((node: Record<string, string>) => node['@type'])).toEqual(
    ['Organization', 'WebSite', 'SoftwareApplication'],
  );
  // React must render over the text, not try to hydrate it.
  expect(body.lastIndexOf('__EXPO_ROUTER_HYDRATE__=false')).toBeGreaterThan(
    body.lastIndexOf('__EXPO_ROUTER_HYDRATE__=true'),
  );
});

test('SEO prerender is hidden by default via seo-prerender-hide style in <head>', async () => {
  const { body } = await serve('/');

  // The prerender element carries the attribute so the style can target it.
  expect(body).toContain('data-seo-prerender');

  // The hide style is injected into <head> before <body> with an id for easy
  // auditing, uses display:none on the prerender selector, and has a noscript
  // override so crawlers rendering without JS still see the content.
  const headTagIndex = body.indexOf('<head');
  const bodyTagIndex = body.indexOf('<body');
  const hideStyleIndex = body.indexOf('id="seo-prerender-hide"');
  const noscriptIndex = body.indexOf('<noscript>');

  expect(hideStyleIndex).toBeGreaterThanOrEqual(headTagIndex);
  expect(hideStyleIndex).toBeLessThan(bodyTagIndex);
  expect(noscriptIndex).toBeGreaterThanOrEqual(headTagIndex);
  expect(noscriptIndex).toBeLessThan(bodyTagIndex);

  // The style targets the same selector used on the prerender root.
  expect(body).toContain('[data-seo-prerender]{display:none!important}');
  expect(body).toContain('[data-seo-prerender]{display:flex!important}');
});

test('a screen of the app is the untouched shell, kept out of the index', async () => {
  for (const path of [
    '/new',
    '/settings/privacy/blocked',
    '/c/abc',
    '/c/abc/call?incomingCallId=1',
    '/dm/alice',
    '/@alice',
    '/%40alice',
    '/calls/',
  ]) {
    const { response, body } = await serve(path);
    expect([path, response.status]).toEqual([path, 200]);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(body).toBe(SHELL);
  }
});

test('every screen file under app/ is a page, and robots.txt disallows it', async () => {
  const { isAppRoute } = await import('../packages/frontend/worker/site.js');
  const disallowed = [
    ...publicFile('robots.txt')
      .split('# Model')[0]
      .matchAll(/Disallow: (\S+)/g),
  ].map((match) => match[1]);
  const screens = (readdirSync(join(frontend, 'app'), { recursive: true }) as string[]).filter(
    (file) => file.endsWith('.tsx') && !/(^|\/)(_layout|\+[\w-]+)\.tsx$/.test(file),
  );
  expect(screens.length).toBeGreaterThan(0);
  for (const file of screens) {
    const path =
      `/${file}`
        .replace(/\.tsx$/, '')
        .replace('[username]', file.includes('dm/') ? 'alice' : '@alice')
        .replace(/\[\w+\]/g, 'sample')
        .replace(/\/\([^/]+\)/g, '')
        .replace(/\/index$/, '') || '/';
    if (path === '/') continue;
    expect([file, isAppRoute(path)]).toEqual([file, true]);
    expect([file, disallowed.some((prefix) => path.startsWith(prefix))]).toEqual([file, true]);
  }
});

test('anything else is a 404 that is not the app', async () => {
  const files = { '/_sitemap': SHELL, '/+not-found': SHELL };
  for (const path of [
    '/nope',
    '/@',
    '/c',
    '/c/abc/nope',
    '/settings/nope',
    '/sitemap_index.xml',
    '/_expo/static/js/web/entry-old.js',
    '/_sitemap',
    '/+not-found',
    '/%E0%A4%A',
  ]) {
    const { response, body } = await serve(path, files);
    expect([path, response.status]).toEqual([path, 404]);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(body).not.toContain('<script');
  }
});

test('HEAD answers like GET without a body', async () => {
  for (const [path, status] of [
    ['/', 200],
    ['/new', 200],
    ['/nope', 404],
  ] as const) {
    const { response, body } = await serve(path, {}, 'HEAD');
    expect(response.status).toBe(status);
    expect(body).toBe('');
  }
});

test('the sitemap lists only the home page and robots.txt names it', () => {
  const locations = [...publicFile('sitemap.xml').matchAll(/<loc>(.*?)<\/loc>/g)];
  expect(locations.map((match) => match[1])).toEqual(['https://allo.you/']);
  expect(publicFile('robots.txt')).toContain('Sitemap: https://allo.you/sitemap.xml');
  expect(publicFile('llms.txt')).toStartWith('# Allo\n\n> ');
  expect(publicFile('_headers')).toContain(
    '/llms.txt\n  Content-Type: text/plain; charset=utf-8\n',
  );
});

test('hashed assets are immutable for a year, and a missing one is an uncached 404', async () => {
  expect(publicFile('_headers')).toContain(
    '/_expo/static/*\n  Cache-Control: public, max-age=31536000, immutable\n',
  );
  const { response } = await serve('/_expo/static/js/web/entry-0123456789abcdef.js');
  expect(response.status).toBe(404);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
});

// A standard channel's public pages (`worker/channel.js`, ADR 0004): rendered from the API's public reads.

const CHANNEL = {
  id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
  handle: 'oxy_news',
  name: 'Oxy <News>',
  description: 'What we ship. https://oxy.so',
  avatarUrl: 'https://cloud.oxy.so/f/avatar',
  kind: 'standard',
  ownerAccountId: '6a2f851751b784a86fd0e92b',
  followerCount: 1234,
  state: 'live',
  lastPostAt: '2026-12-10T10:00:00.000Z',
  createdAt: '2026-12-01T10:00:00.000Z',
  url: 'https://allo.you/ch/oxy_news',
};
const POST = {
  id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c',
  channelId: CHANNEL.id,
  text: 'Channels are here <b>now</b>\nRead https://allo.you/blog.',
  media: [
    {
      kind: 'image',
      url: 'https://cloud.oxy.so/f/pic',
      mime: 'image/jpeg',
      width: 800,
      height: 600,
    },
  ],
  publishedAt: '2026-12-10T10:00:00.000Z',
  editedAt: null,
  state: 'live',
  reactions: [{ emoji: '🔥', count: 12 }],
  myReaction: null,
  url: `https://allo.you/ch/oxy_news/0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c`,
};

async function serveChannel(path: string, answer: (url: string) => Response) {
  const worker = (await import(entry)).default;
  const asked: string[] = [];
  let assetCalls = 0;
  const response: Response = await worker.fetch(new Request(`https://allo.you${path}`), {
    ASSETS: {
      fetch: async () => {
        assetCalls += 1;
        return new Response(SHELL);
      },
    },
    ALLO_API_FETCH: async (url: string) => {
      asked.push(url);
      return answer(url);
    },
  });
  return { response, body: await response.text(), asked, assetCalls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('a channel page is server-rendered, indexable, escaped, with its previews and no app shell', async () => {
  const { response, body, asked, assetCalls } = await serveChannel('/ch/Oxy_News', () =>
    json({ channel: CHANNEL, items: [POST], nextCursor: 'abc' }),
  );
  expect(asked).toEqual(['https://api.allo.you/public/channels/oxy_news/posts']);
  expect(assetCalls).toBe(0);
  expect(response.status).toBe(200);
  expect(response.headers.get('X-Robots-Tag')).toBeNull();
  expect(response.headers.get('Cache-Control')).toContain('public');
  expect(body).toContain('<link rel="canonical" href="https://allo.you/ch/oxy_news">');
  expect(body).toContain('<meta property="og:image" content="https://cloud.oxy.so/f/avatar">');
  expect(body).toContain('Oxy &lt;News&gt;');
  expect(body).not.toContain('<News>');
  expect(body).toContain('&lt;b&gt;now&lt;/b&gt;');
  expect(body).toContain('<a href="https://allo.you/blog" rel="nofollow ugc noopener">');
  expect(body).toContain('1,234 followers');
  expect(body).toContain('🔥 12');
  expect(body).toContain('"@type":"ProfilePage"');
  expect(body).toContain('?cursor=abc');
  expect(body).not.toContain('<script defer');
});

test('a post page is the permalink: article tags, its image, its date', async () => {
  const { response, body, asked } = await serveChannel(`/ch/oxy_news/${POST.id}`, () =>
    json({ channel: CHANNEL, post: POST }),
  );
  expect(asked).toEqual([`https://api.allo.you/public/channels/oxy_news/posts/${POST.id}`]);
  expect(response.status).toBe(200);
  expect(body).toContain(`<link rel="canonical" href="${POST.url}">`);
  expect(body).toContain('<meta property="og:type" content="article">');
  expect(body).toContain('<meta property="og:image" content="https://cloud.oxy.so/f/pic">');
  expect(body).toContain('"@type":"SocialMediaPosting"');
  expect(body).toContain('"datePublished":"2026-12-10T10:00:00.000Z"');
});

test('a private or missing channel is a 404, a deleted one 410, an API failure 502; none is indexed', async () => {
  for (const [status, expected] of [
    [404, 404],
    [410, 410],
    [500, 502],
  ] as const) {
    const { response } = await serveChannel('/ch/secret_room', () => json({ error: {} }, status));
    expect(response.status).toBe(expected);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
  }
});

test('only well-formed channel paths reach the API', async () => {
  for (const path of ['/ch/ab', '/ch/has-dash', '/ch/ok_handle/x', '/ch/ok_handle/a/b']) {
    const { asked } = await serveChannel(path, () => json({}));
    expect(asked).toEqual([]);
  }
});

// Allo's frame (`worker/frame.js`, ADR 0003, 5.3): its pages are the frame
// build's `frame/index.html`, framable only by Mention's origins.

const FRAME_PAGE =
  '<!doctype html><html lang="en"><head><base href="/frame/"><title>Allo</title></head><body><div id="root"></div></body></html>';
const FRAME_FILES = { '/frame/': FRAME_PAGE, '/frame/entry.js': 'export {}' };

test("the frame's pages are its page, framable only by Mention's origins, never indexed", async () => {
  for (const path of ['/frame', '/frame/', '/frame/chat', '/frame/chat/', '/frame/chat/c_01abc']) {
    const { response, body } = await serve(path, FRAME_FILES);
    expect(response.status).toBe(200);
    expect(body).toBe(FRAME_PAGE);
    expect(response.headers.get('Content-Security-Policy')).toBe(
      'frame-ancestors https://mention.org https://beta.mention.org http://localhost:4350',
    );
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('ETag')).toBeNull();
  }
  const head = await serve('/frame/chat', FRAME_FILES, 'HEAD');
  expect(head.response.status).toBe(200);
  expect(head.body).toBe('');
});

test("the frame's files are assets, and what is neither is a 404", async () => {
  const file = await serve('/frame/entry.js', FRAME_FILES);
  expect(file.response.status).toBe(200);
  expect(file.body).toBe('export {}');
  expect(file.response.headers.get('Content-Security-Policy')).toBeNull();
  for (const path of ['/frame/missing.js', '/frame/chat/a/b', '/frame/index.html', '/framed']) {
    const { response } = await serve(path, FRAME_FILES);
    expect(response.status).toBe(404);
  }
});

test('the frame build missing is a 404, not the app shell', async () => {
  const { response } = await serve('/frame');
  expect(response.status).toBe(404);
});
