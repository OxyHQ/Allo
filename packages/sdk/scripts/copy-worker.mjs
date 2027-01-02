import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Build-time only. Read the bytes checked by Allo's release build from the
// installed package. Never import the script into Metro or fetch it at runtime.
export async function copyAlloWorker(publicDir) {
  const source = new URL('../dist/worker/allo-engine.js', import.meta.url);
  const [worker, expected] = await Promise.all([
    readFile(source),
    readFile(new URL('allo-engine.js.sha256', source), 'utf8'),
  ]);
  if (!worker.length || createHash('sha256').update(worker).digest('hex') !== expected.trim()) {
    throw new Error('Allo engine worker integrity check failed');
  }

  // Metro may already be serving the destination while a developer updates the SDK.
  const target = resolve(publicDir, 'allo-engine.js');
  const temp = `${target}.${randomUUID()}`;
  await mkdir(publicDir, { recursive: true });
  try {
    await writeFile(temp, worker, { flag: 'wx' });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}
