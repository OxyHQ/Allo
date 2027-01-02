/// <reference types="bun-types"/>
// The worker has its own module graph. No Rust glue or storage implementation
// belongs in the React bundle. Refuse a test engine even when the previous
// command run in this checkout was the backend integration suite.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const root = resolve(import.meta.dir, '..');
const sdk = process.argv[2] === '--sdk';
const out = resolve(root, sdk ? '../sdk/dist/worker' : 'public');
const bytes = await readFile(resolve(root, '../engine/pkg/allo_engine_bg.wasm'));
const encoded = bytes.toString('base64');
const source = await readFile(
  resolve(root, '../engine/bloom/bindings/AlloEngineWeb/web/allo_engine_wasm.js'),
  'utf8',
);
if (
  bytes.includes('ktUseLog') ||
  bytes.includes('exportState') ||
  !source.includes(`"${encoded}"`)
) {
  throw new Error(
    'A production build of the engine is required. Run packages/engine/scripts/build-wasm.sh without flags.',
  );
}
const result = await Bun.build({
  entrypoints: [resolve(root, 'worker/allo-engine.ts')],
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
          ({ path }) => ({ path: resolve(root, 'worker/storage', `${path.split('/').at(-1)}.ts`) }),
        );
      },
    },
  ],
});
if (!result.success)
  throw new AggregateError(result.logs, 'The Allo engine worker failed to bundle');

// Both clients serve the exact same standalone script. Check the final bytes
// too, so a stale binding or a build that creates extra chunks cannot ship.
if (result.outputs.length !== 1) throw new Error('Expected one standalone Allo engine worker');
const worker = Buffer.from(await result.outputs[0].arrayBuffer());
if (
  !worker.includes(encoded) ||
  !worker.includes('__wbg_alloengine_free') ||
  worker.includes('ktUseLog') ||
  worker.includes('exportState')
) {
  throw new Error('Missing or invalid production engine in the Allo worker');
}
await mkdir(out, { recursive: true });
await writeFile(resolve(out, 'allo-engine.js'), worker);
if (sdk) {
  const digest = createHash('sha256').update(worker).digest('hex');
  await writeFile(resolve(out, 'allo-engine.js.sha256'), `${digest}\n`);
} else {
  // Calls open in Allo. Only Allo itself ships LiveKit's worker.
  await copyFile(
    require.resolve('livekit-client/e2ee-worker'),
    resolve(out, 'call-encryption.worker.js'),
  );
}
