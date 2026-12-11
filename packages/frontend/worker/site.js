/**
 * What each address of allo.you is. The assets binding no longer falls back to
 * the shell (`not_found_handling = "none"` in `wrangler.toml`), so:
 *
 * - `/` is the one public page: the shell with the home head and text (`home.js`).
 * - `/ch/<handle>` and `/ch/<handle>/<postId>` are a standard channel's public
 *   pages, rendered here from the API (`channel.js`, ADR 0004).
 * - `/frame` and `/frame/chat[/<id>]` are Allo's frame for Mention's web page,
 *   framable only by Mention's origins (`frame.js`, ADR 0003, 5.3); its files
 *   under `/frame/` are plain assets.
 * - A screen of the app is the shell, 200, `noindex`: all of them need sign-in.
 * - A real file (`robots.txt`, a bundle, an icon) is the assets binding's answer.
 * - Everything else is a 404 page that is not the app.
 */
import { matchChannelPath, renderChannel } from './channel.js';
import { isFramePage, serveFrame } from './frame.js';
import { renderHome } from './home.js';

/**
 * Every screen under `app/` but `/`. `scripts/edge-worker.test.ts` fails for a
 * screen file that none of these matches: a new screen needs an entry here, and
 * a `Disallow` in `public/robots.txt`.
 */
const APP_ROUTES = [
  /^\/(calls|homiio-team|new|share|updates)$/,
  /^\/settings(\/(appearance|backup|devices|language|privacy(\/blocked)?))?$/,
  /^\/c\/[^/]+(\/(call|info|members))?$/,
  /^\/(dm|u|updates)\/[^/]+$/,
  // A profile. `app/(chat)/[username].tsx` matches any single segment and draws
  // its own 404 without the `@` (`lib/profile/handle.ts`).
  /^\/@[^/?#\s]+$/,
];

export function isAppRoute(pathname) {
  let path;
  try {
    path = decodeURI(pathname).replace(/(?!^)\/+$/, '');
  } catch {
    return false;
  }
  // `%40` stays encoded through `decodeURI`; the app reads it as `@`.
  return APP_ROUTES.some((route) => route.test(path.replace(/^\/%40/, '/@')));
}

const NOT_FOUND = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Page Not Found - Allo</title>
<style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font-family:system-ui,sans-serif;text-align:center;padding:48px 24px}</style>
</head><body>
<h1>Page not found</h1>
<p>The page you're looking for doesn't exist.</p>
<p><a href="/">Go to Allo</a></p>
</body></html>`;

function notFound(method) {
  return new Response(method === 'HEAD' ? null : NOT_FOUND, {
    status: 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
    },
  });
}

/** The exported `index.html`, unconditionally: its validators do not describe what is served. */
async function readShell(request, env) {
  const shell = await env.ASSETS.fetch(new Request(new URL('/', request.url)));
  const headers = new Headers(shell.headers);
  for (const name of ['content-length', 'etag', 'last-modified']) headers.delete(name);
  return new Response(shell.body, { status: shell.status, headers });
}

const respond = (method, response) => (method === 'HEAD' ? new Response(null, response) : response);

export async function serveSite(request, env) {
  const { method } = request;
  if (method !== 'GET' && method !== 'HEAD') return env.ASSETS.fetch(request);
  const { pathname } = new URL(request.url);

  const channel = matchChannelPath(pathname);
  if (channel) return renderChannel(request, env, channel);

  if (isFramePage(pathname)) return serveFrame(request, env);

  if (pathname === '/') {
    const shell = await readShell(request, env);
    return respond(method, shell.ok ? renderHome(shell) : shell);
  }
  if (isAppRoute(pathname)) {
    const shell = await readShell(request, env);
    shell.headers.set('X-Robots-Tag', 'noindex');
    return respond(method, shell);
  }

  const asset = await env.ASSETS.fetch(request);
  // An HTML file that is no screen (`+not-found.html`, `_sitemap.html`) is not a page either.
  const isPage = asset.headers.get('content-type')?.startsWith('text/html') && asset.status === 200;
  return asset.status === 404 || isPage ? notFound(method) : asset;
}
