/**
 * Allo's frame (ADR 0003, 5.3): `allo.you/frame` (invisible: Mention's page sends
 * through it) and `allo.you/frame/chat[/<id>]` (the chats, AlloSDK's screens on
 * Allo's origin). The page is the Bloom web app `packages/sdk/frame`, built with
 * `--base /frame/` into the assets' `frame/` folder by deploy-frontends.yml, so
 * its files (`/frame/entry.js`, its chunks, the engine's `.wasm`) are plain
 * assets and only its pages come through here.
 *
 * Only Mention's origins may frame it (`frame-ancestors`): the web app and its
 * beta, and Mention's dev server on this machine's port 4350. The page itself
 * listens only to the same list (`ALLO_FRAME_PARENTS` in AlloSDK's
 * `lib/allo-frame`); the header is what keeps every other site from framing it.
 */

/** Who may frame the page. Keep it equal to AlloSDK's `ALLO_FRAME_PARENTS`. */
export const FRAME_ANCESTORS = [
  'https://mention.org',
  'https://beta.mention.org',
  'http://localhost:4350',
];

export const FRAME_CSP = `frame-ancestors ${FRAME_ANCESTORS.join(' ')}`;

/** The frame's pages: `/frame`, `/frame/`, `/frame/chat` and `/frame/chat/<id>`. */
const FRAME_PAGE = /^\/frame(\/|\/chat(\/[^/.]+)?\/?)?$/;

export function isFramePage(pathname) {
  return FRAME_PAGE.test(pathname);
}

/** The frame's `index.html` for any of its pages, with the headers that fence it. */
export async function serveFrame(request, env) {
  const page = await env.ASSETS.fetch(new Request(new URL('/frame/', request.url)));
  if (!page.ok) return page;
  const headers = new Headers(page.headers);
  for (const name of ['content-length', 'etag', 'last-modified']) headers.delete(name);
  headers.set('Content-Security-Policy', FRAME_CSP);
  headers.set('Cache-Control', 'no-cache');
  headers.set('X-Robots-Tag', 'noindex');
  headers.set('X-Content-Type-Options', 'nosniff');
  // Its origin's storage holds the reader's chat keys: never leak the address
  // (a conversation id) to what the frame loads.
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(request.method === 'HEAD' ? null : page.body, {
    status: page.status,
    headers,
  });
}
