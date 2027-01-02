const origin = 'https://api.allo.you';
const publicChannel = /^\/ch\/[a-z0-9_]{3,32}(?:\/[a-z0-9_-]{8,64})?\/?$/i;
const privatePage =
  /^\/(?:new|channels|calls|share|plus|settings(?:\/[a-z]+)?|team\/homiio\/[a-zA-Z0-9_-]+|c\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)?)\/?$/;
const staticFile = /^\/(?:_expo\/|assets\/|\.well-known\/|[^/]+\.[a-z0-9]+$)/i;
const csp = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self' https://oxy.so https://*.oxy.so",
  'frame-src https://oxy.so https://*.oxy.so',
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https://oxy.so https://*.oxy.so",
  "media-src 'self' data: blob: https://*.oxy.so",
  "connect-src 'self' data: blob: https://api.allo.you wss://api.allo.you https://api.homiio.com https://oxy.so https://*.oxy.so wss://*.oxy.so https://*.r2.cloudflarestorage.com https://*.amazonaws.com",
  "require-trusted-types-for 'script'",
  'trusted-types default',
].join('; ');

function secured(request, response) {
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', csp);
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Strict-Transport-Security', 'max-age=31536000');
  return new Response(request.method === 'HEAD' ? null : response.body, {
    status: response.status,
    headers,
  });
}

async function documentParts(url) {
  // Never forward cookies, session headers, draft text, team links or chat
  // identifiers. Only these public documents need an origin request.
  const target = new URL(origin);
  target.pathname = url.pathname;
  const cursor = url.searchParams.get('cursor');
  if (publicChannel.test(url.pathname) && cursor && /^[A-Za-z0-9_-]{1,200}$/.test(cursor))
    target.searchParams.set('cursor', cursor);
  return fetch(target, {
    headers: { 'X-Bloom-Document': 'parts' },
    // Workers reject `redirect: 'error'` without the `fetch_redirect_error` flag, and the throw fell back to the noindex shell for
    // every page. `manual` hands a redirect back as a 3xx, which no caller below accepts.
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
  });
}

function text(body, status, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      ...extra,
    },
  });
}

async function serve(request, assets) {
  if (!['GET', 'HEAD'].includes(request.method))
    return text('Method not allowed', 405, { allow: 'GET, HEAD' });
  const url = new URL(request.url);
  const path = url.pathname;
  const asset = (path) => assets.fetch(new URL(path, url.origin));
  const file = path === '/robots.txt' || path === '/sitemap.xml';
  if (!file && path !== '/index.html' && staticFile.test(path)) {
    const answer = await asset(path);
    if (!answer.ok || answer.headers.get('content-type')?.includes('text/html'))
      return text('Not found', 404);
    const headers = new Headers(answer.headers);
    headers.set(
      'cache-control',
      path.startsWith('/_expo/static/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    return new Response(answer.body, { status: answer.status, headers });
  }
  if (file) {
    const answer = await documentParts(url).catch(() => null);
    const expected = path === '/robots.txt' ? 'text/plain' : 'application/xml';
    if (!answer?.ok || !answer.headers.get('content-type')?.startsWith(expected))
      return text('Unavailable', 503);
    return new Response(answer.body, {
      headers: {
        'content-type': expected + '; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    });
  }
  const app = privatePage.test(path);
  const page = path === '/' || publicChannel.test(path);
  const [entry, answer] = await Promise.all([
    asset('/index.html'),
    page ? documentParts(url).catch(() => null) : null,
  ]);
  if (!entry.ok) return text('Unavailable', 503);
  let html = await entry.text();
  let status = app || path === '/' || path === '/index.html' ? 200 : page ? 503 : 404;
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    'x-robots-tag': 'noindex',
  });
  let head = '<meta name="robots" content="noindex">';
  let body = '';
  if (
    answer &&
    [200, 404, 410].includes(answer.status) &&
    answer.headers.get('content-type')?.startsWith('application/vnd.bloom.document+json')
  ) {
    const parts = await answer.json().catch(() => null);
    if (
      parts?.document === 'page' &&
      typeof parts.head === 'string' &&
      typeof parts.body === 'string'
    ) {
      status = answer.status;
      if (status === 200) headers.delete('x-robots-tag');
      head = parts.head;
      body = parts.body;
      if (/<title\b/i.test(head)) html = html.replace(/<title>[^<]*<\/title>/i, '');
      if (/^[a-zA-Z-]{2,15}$/.test(parts.lang))
        html = html.replace('<html lang="en">', () => '<html lang="' + parts.lang + '">');
    }
  }
  // Function replacements preserve literal $&, $1 and $` sequences in posts.
  html = html
    .replace(/<noscript>[^<]*<\/noscript>/i, '')
    .replace('</head>', () => head + '</head>')
    .replace('<div id="root">', () => body + '<div id="root">');
  return new Response(html, { status, headers });
}

export default {
  async fetch(request, env) {
    const answer = await serve(request, env.ASSETS).catch(() => text('Unavailable', 503));
    return secured(request, answer);
  },
};
