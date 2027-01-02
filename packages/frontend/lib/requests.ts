import { useEffect, useMemo, useState, useRef } from 'react';
import { useOxy } from '@oxy.so/services/ui/client';
import { request, type Method } from './chat/http';
import { useAlloHost } from './host';

export interface AccountClient {
  readonly id: string;
  readonly oxyServices: ReturnType<typeof useOxy>['oxyServices'];
  readonly clientId: string;
  readonly api: string;
}

/** Keep the originating account and client, never a snapshot of its bearer. */
export function useAlloAccount(id: string): AccountClient {
  const { oxyServices } = useOxy();
  const { api, clientId } = useAlloHost();
  return useMemo(() => ({ id, oxyServices, api, clientId }), [id, oxyServices, api, clientId]);
}

export function isCurrentAccount({ id, oxyServices }: AccountClient) {
  return Boolean(id && oxyServices.session.userId === id);
}

export function assertCurrent(account: AccountClient) {
  const { accessToken } = account.oxyServices.session;
  if (!isCurrentAccount(account) || !accessToken) throw new Error('signed_out');
  return accessToken;
}

/** An asynchronous screen read is only ever visible to its originating
 * account, session and route. Chat transcripts never enter a query cache. */
export function useRead<T>(id: string | null, read: () => Promise<T>, delay = 0) {
  const { user, activeSessionId, oxyServices } = useOxy();
  const { api, clientId } = useAlloHost();
  const [counter, refresh] = useState(0);
  // The host can replace its Oxy provider while keeping the same signed-in user.
  const key = useMemo(
    () =>
      id === null
        ? null
        : { userId: user?.id, activeSessionId, oxyServices, api, clientId, id, counter },
    [user?.id, activeSessionId, oxyServices, api, clientId, id, counter],
  );
  const [result, finish] = useState<{ key: typeof key; value?: T; failed?: boolean }>();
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
  account: AccountClient,
  path: string,
  method: Method = 'GET',
  body?: unknown,
  api = account.api,
) {
  const token = assertCurrent(account);
  const data = await request<T>(
    api,
    path,
    method,
    { authorization: 'Bearer ' + token },
    body === undefined ? undefined : JSON.stringify(body),
  );
  if (!isCurrentAccount(account)) throw new Error('account_changed');
  return data;
}
