/**
 * Guards over the Bloom sources of AlloSDK and the Allo app (the audit's [CH] items 18 and 26):
 * - Allo's socket is listened to once for the session, by `AlloChatListener` at a host's root, never by a screen: a
 *   screen's `.listen()` brings back the per-screen socket whose two listeners set its auth in turn.
 * - A list's skeleton is BloomUI's `ListSkeleton`: no hand-made `…Skeleton` view in these packages.
 */
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const packages = join(import.meta.dir, '..', '..', '..');
const roots = [join(packages, 'sdk', 'bloom'), join(packages, 'frontend')];

function bloomFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...bloomFiles(path));
    else if (name.endsWith('.bloom') && !name.endsWith('.test.bloom')) out.push(path);
  }
  return out;
}

const sources = roots.flatMap(bloomFiles).map((path) => ({
  path: relative(packages, path),
  text: readFileSync(path, 'utf8'),
}));

describe('AlloSDK and the Allo app', () => {
  it('reads the Bloom sources', () => {
    expect(sources.length).toBeGreaterThan(20);
  });

  it('listen on Allo’s socket only through AlloChatListener, never from a screen', () => {
    const callers = sources
      .filter((source) => /\.listen\(\)/.test(source.text))
      .map((source) => source.path);
    expect(callers).toEqual(['sdk/bloom/components/allo-inbox/AlloInbox.bloom']);
    const inbox = sources.find((source) => source.path === callers[0])?.text ?? '';
    const listener = inbox.slice(inbox.indexOf('public struct AlloChatListener'));
    expect(inbox.split('.listen()').length - 1).toBe(1);
    expect(listener).toContain('.listen()');
  });

  it('draw a list’s skeleton with BloomUI’s ListSkeleton, never a view of their own', () => {
    const own = sources
      .filter((source) =>
        /struct \w*ListSkeleton\b|struct \w*(Inbox|Session|Devices)Skeleton\b/.test(source.text),
      )
      .map((source) => source.path);
    expect(own).toEqual([]);
  });
});
