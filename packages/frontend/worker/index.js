import { handleWellKnown } from './appAssociation.js';

/**
 * Everything the Expo export writes here is named by a hash of its content, and
 * `public/_headers` marks it `immutable` for a year.
 */
const HASHED_PREFIX = '/_expo/static/';

/**
 * `/.well-known/*` is answered here (App Links and Universal Links documents, a
 * JSON 404 for anything else) and never reaches the assets binding, whose
 * single-page-application fallback would answer it with `index.html` and 200.
 *
 * That same fallback answers a hashed name this deploy does not have (an old tab
 * asking for the last release's chunk) with `index.html`, and `_headers` matches
 * on the request path, so the year-long cache rule would pin that HTML to the
 * name in the browser. Such a miss is a 404 that nothing keeps.
 *
 * Every other request goes to the assets binding untouched.
 */
export default {
  async fetch(request, env) {
    const wellKnown = handleWellKnown(request, env);
    if (wellKnown) return wellKnown;
    const response = await env.ASSETS.fetch(request);
    if (
      new URL(request.url).pathname.startsWith(HASHED_PREFIX) &&
      (response.headers.get('content-type') ?? '').startsWith('text/html')
    ) {
      return new Response('Not found', {
        status: 404,
        headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' },
      });
    }
    return response;
  },
};
