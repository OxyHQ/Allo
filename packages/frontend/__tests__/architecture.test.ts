import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const sources = Array.from(new Bun.Glob('{app,components,lib}/**/*.{tsx,ts}').scanSync(root)).map(
  (name) => ({
    name,
    text: readFileSync(resolve(root, name), 'utf8'),
  }),
);
function callers(pattern: RegExp) {
  return sources
    .filter((item) => pattern.test(item.text))
    .map((item) => item.name)
    .sort();
}

describe('One React session owns each device', () => {
  it('lets only AlloChat subscribe to the transport', () => {
    expect(sources.length).toBeGreaterThan(25);
    expect(callers(/from ['"]socket\.io-client['"]/)).toEqual(['lib/chat/chat.ts']);
    expect(callers(/new AlloChat\(/)).toEqual(['components/Session.tsx']);
    expect(callers(/new Worker\(/)).toEqual([
      'lib/calls/encryption.web.ts',
      'lib/chat/installation.web.ts',
    ]);
    expect(readFileSync(resolve(root, 'lib/calls/encryption.web.ts'), 'utf8')).toContain(
      "new Worker('/call-encryption.worker.js')",
    );
  });
  it('keeps the Rust binding, vault and state-wrapping operations out of the page', () => {
    expect(
      callers(
        /from ['"]@allo\/engine['"]|engineExportWrapped|engineRestoreWrapped|secretVaultPut|secretVaultGet|isolatedKeyOpen/,
      ),
    ).toEqual([]);
  });
  it('uses Bloom controls and skeletons throughout', () => {
    expect(callers(/function (?:MenuButton|\w*(?:List|Inbox|Session|Devices)Skeleton)\b/)).toEqual(
      [],
    );
    expect(callers(/from ['"]@oxy\.so\/bloom\/message-bubble['"]/)).toContain(
      'components/Thread.tsx',
    );
    expect(callers(/from ['"]@oxy\.so\/bloom\/list['"]/).length).toBeGreaterThan(4);
  });
});
