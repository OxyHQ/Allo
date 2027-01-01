import { randomUUID } from 'expo-crypto';
import { requireNativeModule } from 'expo-modules-core';
import type { Installation } from './engine';

interface AlloNative {
  dispatch(session: string, account: string, request: string): Promise<string>;
  read(account: string, key: string): string | null;
  write(account: string, key: string, value: string | null): void;
}

const held = new Map<string, Promise<unknown>>();
export function createInstallation(account: string): Installation {
  const module = requireNativeModule<AlloNative>('AlloEngine');
  const session = randomUUID();
  return {
    request: (command) => module.dispatch(session, account, JSON.stringify(command)),
    read: (key) => module.read(account, key),
    write: (key, value) => module.write(account, key, value),
    lock(work) {
      const next = (held.get(account) ?? Promise.resolve()).then(work, work);
      held.set(account, next);
      const done = () => {
        if (held.get(account) === next) held.delete(account);
      };
      void next.then(done, done);
      return next;
    },
    dispose() {
      /* The lock holder releases the account in done(). */
    },
  };
}
