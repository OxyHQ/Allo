import { useEffect, useState, useRef } from 'react';
import { useOxy } from '@oxy.so/services/ui/client';
import { request, type Method } from './chat/http';
import { oxyServices } from './oxy';
import { ALLO_PLATFORM_URL } from '@/config';

/** An asynchronous screen read is only ever visible to its originating
 * account, session and route. Chat transcripts never enter a query cache. */
export function useRead<T>(id: string | null, read: () => Promise<T>, delay = 0) {
  const { user, activeSessionId } = useOxy();
  const [counter, refresh] = useState(0);
  const key = id === null ? null : JSON.stringify([user?.id, activeSessionId, id, counter]);
  const [result, finish] = useState<{ key: string; value?: T; failed?: boolean }>();
  const work = useRef(read);
  useEffect(() => {
    work.current = read;
  });
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const timer = setTimeout(() => {
      void work.current().then(
        (value) => {
          if (live) finish({ key, value });
        },
        () => {
          if (live) finish({ key, failed: true });
        },
      );
    }, delay);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, delay]);
  const current = result?.key === key ? result : undefined;
  return {
    value: current?.value,
    failed: Boolean(current?.failed),
    pending: key !== null && !current,
    refresh: () => refresh((n) => n + 1),
  };
}

export function useTask() {
  const [busy, update] = useState(false);
  const [error, setError] = useState('');
  const held = useRef(false);
  async function run(task: () => Promise<void>, issue = 'allo.send.notSent') {
    if (held.current) return;
    held.current = true;
    update(true);
    setError('');
    try {
      await task();
    } catch {
      setError(issue);
    } finally {
      held.current = false;
      update(false);
    }
  }
  return { busy, error, run, setError };
}

export async function accountRequest<T>(
  account: string,
  path: string,
  method: Method = 'GET',
  body?: unknown,
  api = ALLO_PLATFORM_URL,
) {
  if (!account || oxyServices.session.userId !== account || !oxyServices.session.accessToken)
    throw new Error('signed_out');
  const data = await request<T>(
    api,
    path,
    method,
    { authorization: 'Bearer ' + oxyServices.session.accessToken },
    body === undefined ? undefined : JSON.stringify(body),
  );
  if (oxyServices.session.userId !== account) throw new Error('account_changed');
  return data;
}
