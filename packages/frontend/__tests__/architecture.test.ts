import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
  it('shares compatible Core and Contracts instances across the app and Oxy Services', () => {
    const app = createRequire(resolve(root, 'package.json'));
    const manifest = app('@oxy.so/services/package.json');
    const services = createRequire(app.resolve('@oxy.so/services/package.json'));
    const core = '@oxy.so/core/package.json';
    expect(Bun.semver.satisfies(app(core).version, manifest.peerDependencies['@oxy.so/core'])).toBe(
      true,
    );
    expect(services.resolve(core)).toBe(app.resolve(core));

    // Protocol can be hoisted beside the server even when Core is app-local.
    const fromCore = createRequire(app.resolve(core));
    const protocol = createRequire(fromCore.resolve('@oxy.so/protocol/package.json'));
    const contracts = '@oxy.so/contracts/package.json';
    expect(
      Bun.semver.satisfies(services(contracts).version, manifest.dependencies['@oxy.so/contracts']),
    ).toBe(true);
    expect(fromCore.resolve(contracts)).toBe(services.resolve(contracts));
    expect(protocol.resolve(contracts)).toBe(services.resolve(contracts));
  });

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
    const bubbles = callers(/from ['"]@oxy\.so\/bloom\/message-bubble['"]/);
    expect(bubbles).toContain('components/Thread.tsx');
    expect(bubbles).toContain('components/ChatTurn.tsx');
    expect(callers(/from ['"]@oxy\.so\/bloom\/list['"]/).length).toBeGreaterThan(4);
  });
});
