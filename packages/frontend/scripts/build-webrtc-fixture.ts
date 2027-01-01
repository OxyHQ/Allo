/// <reference types="bun-types"/>
// Test-only entry. No capture hardware, room credentials or HTML endpoint.
// The bundle goes to the browser harness on stdout, never to public/ or dist/.
import { resolve } from 'node:path';
const calls = resolve(import.meta.dir, '../lib/calls');
const result = await Bun.build({
  entrypoints: [resolve(calls, 'webrtc.ts')],
  target: 'browser',
  format: 'iife',
  minify: true,
  plugins: [
    {
      name: 'web-platform',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/(encryption|globals)$/ }, ({ path, importer }) =>
          importer.startsWith(calls + '/') ? { path: resolve(calls, path + '.web.ts') } : undefined,
        );
        builder.onLoad({ filter: /\/calls\/webrtc\.ts$/ }, async ({ path }) => ({
          contents:
            (await Bun.file(path).text()) +
            "\nimport {createEncryption} from './encryption';globalThis.fixture={createCallMedia,createEncryption};",
          loader: 'ts',
        }));
      },
    },
  ],
});
if (!result.success) throw new AggregateError(result.logs, 'Could not build the test entry');
await Bun.write(Bun.stdout, result.outputs[0]);
