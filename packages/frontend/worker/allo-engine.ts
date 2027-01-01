import { deviceState } from './device-state';
import type { Command } from '../lib/chat/engine';

const dispatch = deviceState();
let chain = Promise.resolve();
globalThis.onmessage = ({ data }: { data: { id: number; command: Command } }) => {
  chain = chain.then(async () => {
    try {
      if (!globalThis.indexedDB) throw new Error('storage_unavailable');
      globalThis.postMessage({ id: data.id, reply: await dispatch(data.command) });
    } catch {
      globalThis.postMessage({ id: data.id, reply: '{"error":{"code":"device_unavailable"}}' });
    }
  });
};
