import { expect, it } from 'bun:test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import '../lib/configureSchemas';
import { channelPostEventSchema } from '@allo/shared-types';

it('keeps the schema setup on the CommonJS entry used by the compiled DTOs', async () => {
  // Metro follows package export conditions. A value import here would add
  // the ESM parser and its locale tables to the web bundle.
  const source = await Bun.file(resolve(import.meta.dir, '../lib/configureSchemas.ts')).text();
  const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(source);
  expect(imports.filter((item) => item.path === 'zod' || item.path.startsWith('zod/'))).toEqual([
    { kind: 'require-call', path: 'zod' },
  ]);
});

it('keeps the shared channel parser jitless for valid and invalid input', () => {
  const fromShared = createRequire(require.resolve('@allo/shared-types'));
  expect(fromShared.resolve('zod')).toBe(require.resolve('zod'));
  const zod = fromShared('zod') as typeof import('zod');
  expect(zod.config().jitless).toBe(true);
  const event = { channelId: 'test-channel', postId: 'test-post' };
  expect(channelPostEventSchema.parse(event)).toEqual(event);
  expect(channelPostEventSchema.safeParse({ ...event, postId: '../post' }).success).toBe(false);
});
