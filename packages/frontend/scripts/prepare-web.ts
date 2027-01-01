/// <reference types="bun-types"/>
import { resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';

// Trusted Types runs before Metro. Permit only this build's own lazy chunks
// and the device and LiveKit workers. No dynamic source or markup is trusted.
const dist = resolve(import.meta.dir, '../dist');
const allowed = ['/allo-engine.js', '/call-encryption.worker.js'];
for await (const name of new Bun.Glob('_expo/static/js/web/*.js').scan(dist))
  allowed.push('/' + name);
const bootstrap = `(() => {
  if (!globalThis.trustedTypes) return;
  const files = new Set(${JSON.stringify(allowed.sort())});
  trustedTypes.createPolicy('default', {
    createScriptURL(value) {
      const url = new URL(value, location.href);
      if (url.origin === location.origin && !url.search && !url.hash && files.has(url.pathname)) return url.href;
      throw new TypeError('Unexpected script URL');
    },
    createHTML(value) {
      if (value === '') return '';
      throw new TypeError('Unexpected dynamic HTML');
    },
  });
})();`;
const entry = resolve(dist, 'index.html');
const html = await readFile(entry, 'utf8');
if (!html.includes('</head>') || !html.includes('src="/_expo/static/js/web/entry-'))
  throw new Error('Unexpected Expo output');
await writeFile(resolve(dist, 'trusted.js'), bootstrap);
await writeFile(
  entry,
  html.replace(
    '<head>',
    '<head>\n    <script src="/trusted.js"></script>\n    <link rel="manifest" href="/manifest.json">\n    <link rel="apple-touch-icon" href="/apple-touch-icon.png">',
  ),
);
