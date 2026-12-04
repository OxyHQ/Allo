import { handleWellKnown } from './appAssociation.js';
import { serveSite } from './site.js';

/**
 * `/.well-known/*` is answered by `appAssociation.js` (App Links and Universal
 * Links documents, a JSON 404 for anything else) and never reaches the assets
 * binding. Every other request is `site.js`'s: pages, files and 404s.
 */
export default {
  fetch(request, env) {
    return handleWellKnown(request, env) ?? serveSite(request, env);
  },
};
