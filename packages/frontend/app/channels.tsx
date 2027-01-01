import { useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { ChatSearchField } from '@oxy.so/bloom/chat-list';
import { Button } from '@oxy.so/bloom/button';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { RiAddLine } from '@oxy.so/bloom/icons/RiAddLine';
import type { Channel } from '@allo/shared-types';
import { useRead } from '@/lib/requests';
import { channelLink, useReader, useFollowed, type ChannelPage } from '@/lib/channels';
import { ChannelForm } from '@/components/ChannelForm';
import { Page, Failure } from '@/components/State';

export default function Channels() {
  const { t } = useTranslation();
  const reader = useReader();
  const [query, search] = useState('');
  const [creating, create] = useState(false);
  const [cursor, setCursor] = useState('');
  const [previous, setPrevious] = useState<Channel[]>([]);
  const followed = useFollowed();
  const term = query.trim().slice(0, 64);
  const path =
    (reader.account ? '/discover' : '') +
    '?limit=30&q=' +
    encodeURIComponent(term) +
    (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
  const list = useRead(
    reader.pending ? null : path,
    () => reader.read<ChannelPage<Channel>>(path),
    term ? 200 : 0,
  );
  const all = [...previous, ...(list.value?.items ?? [])];
  if (creating && reader.account) return <ChannelForm close={() => create(false)} />;
  const rows = new Map<string, Channel>();
  if (!term) for (const channel of followed.value ?? []) rows.set(channel.id, channel);
  for (const channel of all) rows.set(channel.id, channel);
  const items: ListEntry[] = [...rows.values()].map((channel) => ({
    id: channel.id,
    onPress: () => router.push(channelLink(channel.handle)),
    conversation: {
      kind: 'channel',
      avatar: channel.avatarUrl ?? undefined,
      name: channel.name,
      preview: { text: channel.description || '@' + channel.handle },
      unreadCount: channel.viewer?.unread,
      muted: channel.viewer?.muted,
      time: channel.viewer?.following ? t('allo.channels.following') : undefined,
    },
  }));
  return (
    <Page
      title={t('tabs.channels')}
      actions={
        reader.account ? (
          <Button
            appearance="plain"
            icon={RiAddLine}
            accessibilityLabel={t('allo.channels.create.title')}
            onPress={() => create(true)}
          />
        ) : undefined
      }
    >
      <View className="px-4 pb-3">
        <ChatSearchField
          value={query}
          onChangeText={(value) => {
            search(value);
            setPrevious([]);
            setCursor('');
          }}
          placeholder={t('allo.channels.search')}
        />
      </View>
      <List
        scrollable
        style={{ flex: 1 }}
        items={items}
        loading={!items.length && (reader.pending || list.pending)}
        empty={
          list.failed ? (
            <Failure message="allo.channels.loadFailed" retry={list.refresh} />
          ) : (
            <EmptyState
              title={t(term ? 'allo.channels.noResults' : 'allo.channels.discoverEmpty')}
            />
          )
        }
        footer={
          list.value?.nextCursor ? (
            <Button
              appearance="plain"
              onPress={() => {
                setPrevious(all);
                setCursor(list.value?.nextCursor ?? '');
              }}
            >
              {t('allo.inbox.showAll')}
            </Button>
          ) : undefined
        }
      />
    </Page>
  );
}
