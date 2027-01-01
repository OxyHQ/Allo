import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { router } from 'expo-router';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { ChatSearchField, ChatFolderTabs } from '@oxy.so/bloom/chat-list';
import { ChatBackground, ChatSplitLayout } from '@oxy.so/bloom/chat-screen';
import { PageHeader } from '@oxy.so/bloom/page-header';
import { Button } from '@oxy.so/bloom/button';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { RiBroadcastLine } from '@oxy.so/bloom/icons/RiBroadcastLine';
import { RiSettings4Line } from '@oxy.so/bloom/icons/RiSettings4Line';
import { RiEditBoxLine } from '@oxy.so/bloom/icons/RiEditBoxLine';
import { usePeople } from '@/lib/people/usePeople';
import { chatPath, validId } from '@/lib/links';
import type { Conversation } from '@/lib/chat/record';
import { useChats } from './Session';
import { home } from './State';
import { Thread } from './Thread';

type Props = { id?: string; focus?: string; initial?: string };
export function Workspace({ id, focus, initial }: Props) {
  const { t, i18n } = useTranslation();
  const { state } = useChats();
  const [query, search] = useState('');
  const [folder, setFolder] = useState('all');
  const conversations = state.conversations.filter((row) => !row.channelId);
  const people = usePeople([...conversations.map((c) => c.peer), id ?? '']);
  const selected =
    conversations.find((row) => row.id === id) ?? conversations.find((row) => row.peer === id);
  const count = conversations.filter((c) => c.request).length;
  const unread = conversations.filter((c) => !c.request && c.unread).length;
  const term = query.trim().toLocaleLowerCase();
  const last = useMemo(() => {
    const result = new Map<string, string>();
    for (const message of state.messages) {
      result.set(message.conversationId, message.text || message.attachment?.name || '');
    }
    return result;
  }, [state.messages]);
  const title = (row: Conversation) =>
    row.group ? row.name || t('allo.group.untitled') : people.name(row.peer);
  const items: ListEntry[] = [];
  const found = new Set<string>();
  if (term)
    for (const message of state.messages)
      if (message.text.toLocaleLowerCase().includes(term)) found.add(message.conversationId);
  for (const row of conversations) {
    if (row.request !== (folder === 'requests') || (folder === 'unread' && !row.unread)) continue;
    const name = title(row);
    if (term && !found.has(row.id) && !name.toLocaleLowerCase().includes(term)) continue;
    const time = row.lastAt ? new Date(row.lastAt) : undefined;
    items.push({
      id: row.id,
      active: selected?.id === row.id,
      onPress: () => router.push(chatPath(row.id)),
      conversation: {
        kind: row.group ? 'group' : 'direct',
        name,
        avatar: people.person(row.peer)?.avatar,
        time:
          time?.toDateString() === new Date().toDateString()
            ? time.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' })
            : time?.toLocaleDateString(i18n.language),
        preview: { text: last.get(row.id) },
        unreadCount: row.unread,
      },
    });
  }
  const compose = () => router.push('/new');
  const empty = (
    <EmptyState
      title={t('allo.inbox.empty')}
      description={t('allo.inbox.emptyHint')}
      action={{ label: t('allo.inbox.newMessage'), onPress: compose }}
    />
  );
  const list = (
    <View className="flex-1">
      <PageHeader
        safeArea={false}
        title={t('tabs.chats')}
        titleAlign="start"
        onBack={null}
        actions={
          <View className="flex-row items-center gap-1">
            <Button
              appearance="plain"
              icon={RiBroadcastLine}
              accessibilityLabel={t('tabs.channels')}
              onPress={() => router.push('/channels')}
            />
            <Button
              appearance="plain"
              icon={RiSettings4Line}
              accessibilityLabel={t('settings.title')}
              onPress={() => router.push('/settings')}
            />
            <Button
              appearance="plain"
              icon={RiEditBoxLine}
              accessibilityLabel={t('allo.inbox.newMessage')}
              onPress={compose}
            />
          </View>
        }
      />
      <View className="px-3 py-2">
        <ChatSearchField value={query} onChangeText={search} placeholder={t('allo.inbox.search')} />
      </View>
      <ChatFolderTabs
        accessibilityLabel={t('tabs.chats')}
        value={folder}
        onValueChange={setFolder}
        folders={[
          { key: 'all', label: t('allo.inbox.all') },
          { key: 'unread', label: t('allo.inbox.unread'), unreadCount: unread },
          { key: 'requests', label: t('allo.requests.title'), unreadCount: count },
        ]}
      />
      <List
        items={items}
        scrollable
        style={{ flex: 1 }}
        empty={
          !term && folder === 'all' ? (
            empty
          ) : (
            <EmptyState
              title={t(folder === 'requests' ? 'allo.requests.empty' : 'allo.inbox.noMatches')}
            />
          )
        }
      />
    </View>
  );
  return (
    <ChatSplitLayout list={list} pane={id ? 'conversation' : 'list'}>
      {id ? (
        selected || (validId(id) && people.person(id)) ? (
          <Thread
            key={id}
            row={selected}
            title={selected ? title(selected) : people.name(id)}
            peer={selected?.peer ?? id}
            avatar={people.person(selected?.peer ?? id)?.avatar}
            focus={focus}
            initial={initial}
          />
        ) : people.pending ? (
          <List loading />
        ) : (
          <EmptyState
            title={t('allo.conversation.missing')}
            description={t('allo.conversation.missingHint')}
            action={{ label: t('tabs.chats'), onPress: home }}
          />
        )
      ) : (
        <ChatBackground style={{ flex: 1, justifyContent: 'center' }}>
          <EmptyState title="Allo" description={t('allo.inbox.emptyHint')} />
        </ChatBackground>
      )}
    </ChatSplitLayout>
  );
}
