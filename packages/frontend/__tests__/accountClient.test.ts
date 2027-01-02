import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AlloHostContext, type AlloHost } from '../lib/host';

function session() {
  const id = 'current-user';
  return {
    user: { id },
    activeSessionId: 'current-session',
    canUsePrivateApi: true,
    isAuthResolved: true,
    isPrivateApiPending: false,
    oxyServices: {
      session: { userId: id, accessToken: crypto.randomUUID() },
      appData: {
        get: mock(async (_app: string, _key: string) => 'original'),
        set: mock(async (_app: string, _key: string, _value: string) => {}),
      },
    },
  };
}

let oxy = session();
// The unmocked provider imports the device runtime, which is absent from Bun.
mock.module('@oxy.so/services/ui/client', () => ({ useOxy: () => oxy }));
const { useFollowed, useOwners } = await import('../lib/channels');
const { readQuality, writeQuality, entitled } = await import('../lib/files/quality');

const realFetch = globalThis.fetch;
const requests: { url: string; auth: string | null }[] = [];
beforeEach(() => {
  oxy = session();
  requests.length = 0;
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    requests.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ data: { accountId: oxy.user.id, hasPlus: true } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Reading = { owners: string[]; followed: ReturnType<typeof useFollowed> };
function Probe({ observe }: { observe: (value: Reading) => void }) {
  const owners = useOwners().map((owner) => owner.id);
  const followed = useFollowed();
  observe({ owners, followed });
  return null;
}

function renderHost(administers = false, clientId = 'embedded') {
  const value: AlloHost = {
    api: 'https://allo.invalid',
    clientId,
    administers,
    deviceName: 'Fixture',
    navigate() {},
    home() {},
    backToChannels() {},
  };
  const renders: Reading[] = [];
  const observe = (reading: Reading) => renders.push(reading);
  const probe = createElement(Probe, { observe });
  renderToStaticMarkup(createElement(AlloHostContext.Provider, { value }, probe));
  return renders[0];
}

it('loads follows without waiting for managed accounts in an embedded client', () => {
  const { owners, followed } = renderHost();
  expect(owners).toEqual([]);
  expect(followed.scope).toBeTruthy();
  expect(followed.scope).not.toBe(renderHost(false, 'other').followed.scope);
  expect(followed.reader.client.clientId).toBe('embedded');
  expect(Object.is(followed.reader.client.oxyServices, oxy.oxyServices)).toBe(true);
  const app = renderHost(true);
  expect(app.owners).toEqual([oxy.user.id]);
  expect(app.followed.scope).toBeNull();
});

it('reads the current bearer at request time and rejects crossed accounts', async () => {
  const { reader } = renderHost().followed;
  const token = crypto.randomUUID();
  oxy.oxyServices.session.accessToken = token;
  expect(await entitled(reader.client)).toBe(true);
  expect(requests).toEqual([{ url: 'https://allo.invalid/api/plus', auth: `Bearer ${token}` }]);
  const pending = reader.read('/fixture');
  oxy.oxyServices.session.userId = 'different-user';
  await expect(pending).rejects.toThrow('account_changed');
  await expect(reader.write('/fixture', 'PUT')).rejects.toThrow('signed_out');
  expect(requests).toHaveLength(2);
});

it('uses the injected app data with the established quality keys and rejects late reads', async () => {
  const { client } = renderHost().followed.reader;
  const { appData } = oxy.oxyServices;
  await writeQuality(client, 'hd');
  expect(appData.set).toHaveBeenCalledWith('allo', 'upload-quality', 'hd');
  const pending = readQuality(client);
  oxy.oxyServices.session.userId = 'different-user';
  await expect(pending).rejects.toThrow('signed_out');
  expect(appData.get).toHaveBeenCalledWith('allo', 'upload-quality');
  await expect(writeQuality(client, 'standard')).rejects.toThrow('signed_out');
  expect(appData.set).toHaveBeenCalledTimes(1);
});

it('keeps a public channel read anonymous even if the provider still has a bearer', async () => {
  oxy.canUsePrivateApi = false;
  const { reader, scope } = renderHost().followed;
  expect(scope).toBeNull();
  await reader.read('/public-handle');
  expect(requests).toEqual([
    { url: 'https://allo.invalid/public/channels/public-handle', auth: null },
  ]);
  expect(() => reader.write('/fixture', 'POST')).toThrow('signed_out');
});
