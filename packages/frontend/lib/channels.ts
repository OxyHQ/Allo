import { useOxy } from '@oxy.so/services/ui/client';
import type { Channel, ChannelPost } from '@allo/shared-types';
import { request, type Method } from './chat/http';
import type { Message, Reaction } from './chat/record';
import { accountRequest, useAlloAccount, useRead } from './requests';
import { useAlloHost } from './host';

export type ChannelPage<T> = { items: T[]; nextCursor?: string | null };
export function useReader() {
  const { user, canUsePrivateApi, isAuthResolved, isPrivateApiPending } = useOxy();
  const account = canUsePrivateApi ? user?.id : undefined;
  const client = useAlloAccount(account ?? '');
  return {
    account,
    client,
    pending: !isAuthResolved || isPrivateApiPending,
    read<T>(path: string) {
      return account
        ? accountRequest<T>(client, '/v1/channels' + path)
        : request<T>(client.api, '/public/channels' + path, 'GET', {});
    },
    write<T>(path: string, method: Method, body?: unknown) {
      if (!account) throw new Error('signed_out');
      return accountRequest<T>(client, '/v1/channels' + path, method, body);
    },
  };
}
interface Owner {
  id: string;
  name: string;
}
function useChannelOwners(enabled: boolean) {
  const { user, activeSessionId } = useOxy();
  const me = enabled ? user?.id : undefined;
  const client = useAlloAccount(me ?? '');
  const account = { id: me ?? '', name: user?.name?.displayName || user?.username || me || '' };
  const others = useRead(me ? 'channel-owners' : null, async () => {
    if (!me) return [];
    type Accounts = {
      accounts: {
        accountId: string;
        account?: { username?: string; name?: { displayName?: string } };
      }[];
    };
    const result = await accountRequest<Accounts | { data: Accounts }>(
      client,
      '/accounts',
      'GET',
      undefined,
      client.oxyServices.baseURL,
    );
    const rows = 'data' in result ? result.data : result;
    return rows.accounts
      .filter((node) => node.accountId !== me)
      .map(
        (node): Owner => ({
          id: node.accountId,
          name: node.account?.name?.displayName || node.account?.username || node.accountId,
        }),
      );
  });
  return {
    choices: me ? [account, ...(others.value ?? [])] : [],
    pending: others.pending,
    session: activeSessionId,
  };
}

export function useOwners() {
  const { administers } = useAlloHost();
  return useChannelOwners(administers).choices;
}

export function useFollowed(enabled = true) {
  const reader = useReader();
  const { administers } = useAlloHost();
  const active = Boolean(enabled && !reader.pending && reader.account);
  const { api, clientId } = reader.client;
  const owners = useChannelOwners(active && administers);
  const list = owners.choices
    .slice(0, 25)
    .map((row) => row.id)
    .join(',');
  // Wait for the account list before querying admin channels. Otherwise
  // mounting one inbox fetches the same follows twice for multi-account users.
  const scope =
    active && !owners.pending && (!administers || list)
      ? JSON.stringify([api, clientId, reader.account, owners.session, list])
      : null;
  const result = useRead(scope, async () => {
    const [follows, admin] = await Promise.all([
      reader.read<ChannelPage<Channel>>('?followed=1&limit=50'),
      administers && list
        ? reader.read<ChannelPage<Channel>>('/admin?accounts=' + encodeURIComponent(list))
        : null,
    ]);
    const map = new Map<string, Channel>();
    for (const row of [...follows.items, ...(admin?.items ?? [])]) map.set(row.id, row);
    return [...map.values()];
  });
  return { ...result, reader, scope };
}
export function channelLink(handle: string) {
  return { pathname: '/ch/[handle]' as const, params: { handle } };
}
export const channelTarget = (channel: Channel) => '/' + encodeURIComponent(channel.id);
export async function markPublicChannelRead(
  reader: ReturnType<typeof useReader>,
  channel: Channel,
) {
  // The detail response omits the unread count. An explicit zero in an inbox
  // entry can be skipped, while a followed detail still needs acknowledgement.
  if (
    reader.account &&
    channel.kind === 'standard' &&
    channel.viewer?.following &&
    channel.viewer.unread !== 0
  )
    await reader.write(`${channelTarget(channel)}/read`, 'PUT');
}
export function privatePost(
  message: Message,
  marks: Reaction[],
  me: string,
  channelId: string,
): ChannelPost {
  const emojis = new Map<string, number>();
  let mine: string | null = null;
  for (const mark of marks) {
    if (mark.messageId !== message.id || mark.conversationId !== message.conversationId) continue;
    emojis.set(mark.key, (emojis.get(mark.key) ?? 0) + 1);
    if (mark.account === me) mine = mark.key;
  }
  return {
    id: message.id,
    channelId,
    text: message.text,
    publishedAt: new Date(message.at).toISOString(),
    media: [],
    editedAt: null,
    state: 'live',
    url: null,
    myReaction: mine,
    reactions: [...emojis].map(([emoji, count]) => ({ emoji, count })),
  };
}
