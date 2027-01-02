import { afterEach, beforeEach, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const script = 'self.onmessage = () => {};';
let root: string;
let worker: string;
let destination: string;
let copyAlloWorker: (publicDir: string) => Promise<void>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'allo-copy-'));
  worker = join(root, 'dist/worker/allo-engine.js');
  destination = join(root, 'app/public');
  const copier = join(root, 'scripts/copy-worker.mjs');
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'dist/worker'), { recursive: true });
  await copyFile(join(import.meta.dir, '../../scripts/copy-worker.mjs'), copier);
  ({ copyAlloWorker } = await import(pathToFileURL(copier).href));
  await writeFile(worker, script);
  await writeFile(`${worker}.sha256`, `${createHash('sha256').update(script).digest('hex')}\n`);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('copies only the worker to the consumer, including on repeat builds', async () => {
  await copyAlloWorker(destination);
  await copyAlloWorker(destination);
  expect(await readdir(destination)).toEqual(['allo-engine.js']);
  expect(await readFile(join(destination, 'allo-engine.js'), 'utf8')).toBe(script);
});

it('preserves the last good worker if the installed bytes change', async () => {
  await copyAlloWorker(destination);
  await writeFile(worker, 'truncated');
  await expect(copyAlloWorker(destination)).rejects.toThrow('integrity');
  expect(await readFile(join(destination, 'allo-engine.js'), 'utf8')).toBe(script);
});

it('fails before creating public assets if the checksum was not shipped', async () => {
  await rm(`${worker}.sha256`);
  await expect(copyAlloWorker(destination)).rejects.toThrow();
  await expect(readdir(destination)).rejects.toThrow();
});
