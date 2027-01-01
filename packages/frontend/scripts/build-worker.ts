/// <reference types="bun-types"/>
// The worker has its own module graph. No Rust glue or storage implementation
// belongs in the React bundle. Refuse a test engine even when the previous
// command run in this checkout was the backend integration suite.
import { readFile, copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const root = resolve(import.meta.dir, '..');
const bytes = await readFile(resolve(root, '../engine/pkg/allo_engine_bg.wasm'));
const source = await readFile(
  resolve(root, '../engine/bloom/bindings/AlloEngineWeb/web/allo_engine_wasm.js'),
  'utf8',
);
if (
  bytes.includes('ktUseLog') ||
  bytes.includes('exportState') ||
  !source.includes('"' + bytes.toString('base64') + '"')
) {
  throw new Error(
    'A production build of the engine is required. Run packages/engine/scripts/build-wasm.sh without flags.',
  );
}
const result = await Bun.build({
  entrypoints: [resolve(root, 'worker/allo-engine.ts')],
  outdir: resolve(root, 'public'),
  target: 'browser',
  format: 'iife',
  minify: true,
  // Resolve the two optional store imports in the existing Rust web binding
  // to the same audited IndexedDB modules bundled with this worker.
  plugins: [
    {
      name: 'allo-vault',
      setup(builder) {
        builder.onResolve(
          { filter: /^@oxy\.so\/bloom-language\/dom\/(secret-vault|isolated-key)$/ },
          ({ path }) => ({ path: resolve(root, 'worker/storage', path.split('/').at(-1) + '.ts') }),
        );
      },
    },
  ],
});
if (!result.success)
  throw new AggregateError(result.logs, 'The Allo engine worker failed to bundle');

// Ship LiveKit's published worker unchanged and from this origin only.
await copyFile(
  require.resolve('livekit-client/e2ee-worker'),
  resolve(root, 'public/call-encryption.worker.js'),
);
