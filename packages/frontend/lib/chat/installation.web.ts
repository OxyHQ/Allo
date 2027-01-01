import type { Installation } from './engine';

export function createInstallation(account: string): Installation {
  if (!globalThis.indexedDB || !navigator.locks) throw new Error('storage_unavailable');
  const worker = new Worker('/allo-engine.js');
  const queue = new Map<
    number,
    { resolve: (value: string) => void; reject: (error: Error) => void }
  >();
  let sequence = 0;
  let closed = false;
  const dispose = () => {
    closed = true;
    worker.terminate();
    for (const waiter of queue.values()) waiter.reject(new Error('worker_closed'));
    queue.clear();
  };
  worker.onerror = dispose;
  worker.onmessageerror = dispose;
  worker.onmessage = ({ data }: { data: { id: number; reply: string } }) => {
    queue.get(data.id)?.resolve(data.reply);
    queue.delete(data.id);
  };
  const prefix = 'bloom.kv:allo.chat:' + account;
  return {
    request(command) {
      if (closed) return Promise.reject(new Error('worker_closed'));
      return new Promise<string>((resolve, reject) => {
        const id = ++sequence;
        queue.set(id, { resolve, reject });
        worker.postMessage({ id, command });
      });
    },
    read: (key) => localStorage.getItem(prefix + key),
    write: (key, value) =>
      value === null
        ? localStorage.removeItem(prefix + key)
        : localStorage.setItem(prefix + key, value),
    lock: async (work) =>
      await navigator.locks.request('allo.device.' + account, { mode: 'exclusive' }, work),
    dispose,
  };
}
