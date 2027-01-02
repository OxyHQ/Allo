import { build } from 'esbuild';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../../frontend/', import.meta.url));
const output = fileURLToPath(new URL('../dist/react/', import.meta.url));

// Build from the actual Expo entry graph. The host owns React, Oxy, Bloom and
// Expo. Allo's private wire schemas stay with the screens that consume them.
const { metafile } = await build({
  absWorkingDir: app,
  entryPoints: { 'components/index': 'embed.tsx' },
  outExtension: { '.js': '.mjs' },
  outdir: output,
  bundle: true,
  metafile: true,
  format: 'esm',
  // First-party web embeds use the public Allo origin, including on dev hosts.
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.env.EXPO_PUBLIC_OXY_CLIENT_ID': 'undefined',
  },
  minifySyntax: true,
  target: 'es2022',
  jsx: 'automatic',
  packages: 'external',
  external: ['*.mp3', '*.png'],
  resolveExtensions: ['.web.tsx', '.web.ts', '.tsx', '.ts', '.js', '.json'],
  alias: {
    '@allo/shared-types': resolve(app, '../shared-types/src/index.ts'),
    '@': app,
  },
});

// URL helpers stay independent of React and work in Node and native Expo.
await build({
  absWorkingDir: app,
  entryPoints: ['lib/links.ts'],
  outfile: resolve(output, 'links.js'),
  bundle: true,
  format: 'cjs',
  target: 'es2022',
});

// Check the actual public entry before release, without importing the host's native modules.
const entry = fileURLToPath(import.meta.resolve('@oxy.so/allo-sdk/react'));
const names = metafile.outputs[relative(app, entry)]?.exports;
if (!names) throw new Error('The React export must point to the generated Allo bundle');
const required = [
  'AlloChatProvider',
  'AlloInboxScreen',
  'AlloConversationScreen',
  'AlloComposeScreen',
  'AlloChannelScreen',
];
const missing = required.filter((name) => !names.includes(name));
if (missing.length) throw new Error(`Missing Allo React exports: ${missing.join(', ')}`);

const ui = await readFile(entry, 'utf8');
// Check complete URL literals in the packed JS. A link to another domain
// whose path happens to contain the API address must not satisfy this check.
const urls = new Set(Array.from(ui.matchAll(/["'](https?:\/\/[^"'\s]+)["']/g), (m) => m[1]));
if (!urls.has('https://api.allo.you') || urls.has('http://localhost:4140')) {
  throw new Error('The packaged chat must target the public Allo service');
}

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

// Preserve Metro's literal asset paths so asset registration works in the host.
for (const { imports } of Object.values(metafile.outputs)) {
  for (const item of imports) {
    if (item.kind === 'require-call') throw new Error(`Expected an ES import for ${item.path}`);
    if (!item.path.startsWith('../assets/')) {
      const name = item.path
        .split('/')
        .slice(0, item.path.startsWith('@') ? 2 : 1)
        .join('/');
      if (!Object.hasOwn(manifest.peerDependencies, name))
        throw new Error(`Unexpected runtime dependency: ${item.path}`);
      continue;
    }
    const file = item.path.slice(3);
    const dest = resolve(output, file);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(resolve(app, file), dest);
  }
}
