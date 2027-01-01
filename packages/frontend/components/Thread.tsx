import { useEffect, useState, useRef } from 'react';
import { FlatList, View, KeyboardAvoidingView, Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import { setStringAsync } from 'expo-clipboard';
import { ChatHeader, ChatBackground } from '@oxy.so/bloom/chat-screen';
import { ChatSearchField } from '@oxy.so/bloom/chat-list';
import { ChatComposer } from '@oxy.so/bloom/chat-composer';
import { MessageBubble, DateSeparator, type MessageReaction } from '@oxy.so/bloom/message-bubble';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { Button } from '@oxy.so/bloom/button';
import { usePeople } from '@/lib/people/usePeople';
import { useTask } from '@/lib/requests';
import type { Conversation, Message, Reaction } from '@/lib/chat/record';
import { chatPath, draft } from '@/lib/links';
import { router } from 'expo-router';
import { useChats } from './Session';
import { ThreadDetails } from './ThreadDetails';
import { Notice, home } from './State';
import { AttachmentLink, useAttachments } from './Attachments';
import { NewChat } from './NewChat';

function reactions(marks: Reaction[], message: Message, account: string) {
  const grouped = new Map<string, MessageReaction>();
  for (const mark of marks) {
    if (mark.messageId !== message.id || mark.conversationId !== message.conversationId) continue;
    const old = grouped.get(mark.key);
    grouped.set(mark.key, {
      emoji: mark.key,
      count: (old?.count ?? 0) + 1,
      mine: old?.mine || account === mark.account,
    });
  }
  return [...grouped.values()];
}

interface Props {
  row?: Conversation;
  title: string;
  avatar?: string;
  peer: string;
  focus?: string;
  initial?: string;
}
const emoji = ['❤️', '👍', '😂', '😮', '😢', '🙏'];
export function Thread({ row, title, avatar, peer, focus, initial }: Props) {
  const { t, i18n } = useTranslation();
  const { chat, state } = useChats();
  const [text, edit] = useState(initial ?? '');
  const [query, search] = useState('');
  const [looking, showSearch] = useState(false);
  const [info, details] = useState(false);
  const [selected, select] = useState<Message>();
  const [forward, showForward] = useState(false);
  const { busy, error, run, setError } = useTask();
  const files = useAttachments(chat, row?.groupId ? row.id : undefined);
  const messages = state.messages
    .filter(
      (item) =>
        item.conversationId === row?.id &&
        (!query || item.text.toLocaleLowerCase().includes(query.toLocaleLowerCase())),
    )
    .reverse();
  const people = usePeople(row?.group ? messages.map((m) => m.sender) : []);
  const timeline = useRef<FlatList<Message>>(null);
  const latest = messages[0]?.id;
  const target = messages.findIndex((item) => item.id === focus);
  useEffect(() => {
    if (target < 0 || !focus) return;
    const timer = setTimeout(
      () => timeline.current?.scrollToIndex({ index: target, animated: false, viewPosition: 0.5 }),
      120,
    );
    return () => clearTimeout(timer);
  }, [target, focus]);
  const id = row?.id,
    request = row?.request;
  useEffect(() => {
    if (!id || request || !chat || info) return;
    void chat.markRead(id).catch(() => console.warn('Allo could not mark a conversation as read'));
  }, [chat, id, request, latest, info]);

  if (!chat) return null;
  if (info && row) return <ThreadDetails row={row} title={title} close={() => details(false)} />;
  if (forward && selected?.text) return <NewChat share initial={selected.text} />;

  const canReply = !row?.request && !row?.channelId;
  const send = (value: string) => {
    if ((!value.trim() && !files.items.length) || !canReply || busy) return;
    void run(async () => {
      if (files.items.length) await files.send(value);
      else if (id && row?.groupId) await chat.reply(draft(value), id);
      else {
        const sent = await chat.send(draft(value), peer);
        if (!sent.startsWith('pending:')) router.replace(chatPath(sent));
      }
      edit('');
      select(undefined);
      timeline.current?.scrollToOffset({ offset: 0, animated: true });
    });
  };
  function react(message: Message, key: string) {
    if (!chat || !canReply || message.pending) return;
    select(undefined);
    void run(() => chat.react(message, key), 'allo.inbox.reactionFailed');
  }
  const status = row?.request
    ? t('allo.requests.title')
    : row?.group
      ? t('allo.group.count', { count: row.members.length })
      : row && !row.groupId
        ? t('allo.thread.waiting')
        : undefined;
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'web' ? undefined : 'padding'}
      style={{ flex: 1 }}
    >
      <ChatHeader
        title={title}
        avatarSource={avatar}
        status={status}
        showBack
        onPressBack={home}
        onPressHeader={row ? () => details(true) : undefined}
        onPressMore={row ? () => details(true) : undefined}
        connecting={!state.connected}
        onPressSearch={() => {
          search('');
          showSearch(!looking);
        }}
      />
      {looking ? (
        <View className="px-4 pb-2">
          <ChatSearchField
            onChangeText={search}
            value={query}
            placeholder={t('allo.thread.search')}
            autoFocus
          />
        </View>
      ) : null}
      <ChatBackground variant="pattern" style={{ flex: 1 }}>
        <FlatList
          ref={timeline}
          data={messages}
          inverted
          keyExtractor={(item) => item.id}
          initialNumToRender={22}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 12, gap: 6 }}
          onScrollToIndexFailed={({ averageItemLength, index }) => {
            timeline.current?.scrollToOffset({
              offset: averageItemLength * index,
              animated: false,
            });
            setTimeout(
              () => timeline.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false }),
              200,
            );
          }}
          renderItem={({ item, index }) => {
            const mine = item.sender === chat.accountId;
            const at = new Date(item.at);
            const day = at.toDateString();
            const previous = messages[index + 1];
            const showDate = !previous || new Date(previous.at).toDateString() !== day;
            return (
              <View className="gap-2">
                {showDate ? (
                  <DateSeparator
                    label={at.toLocaleDateString(i18n.language, {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                    })}
                  />
                ) : null}
                <MessageBubble
                  direction={mine ? 'outgoing' : 'incoming'}
                  text={item.text}
                  pending={item.pending}
                  selected={item.id === focus || item.id === selected?.id}
                  senderName={!mine && row?.group ? people.name(item.sender) : undefined}
                  senderColorSeed={item.sender}
                  time={at.toLocaleTimeString(i18n.language, {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                  reactions={reactions(state.reactions, item, chat.accountId)}
                  onToggleReaction={canReply ? (key) => react(item, key) : undefined}
                  onAddReaction={canReply && !item.pending ? () => select(item) : undefined}
                  onLongPress={() => select(item.id === selected?.id ? undefined : item)}
                  onDoublePress={() => react(item, '❤️')}
                  media={
                    item.attachment ? (
                      <AttachmentLink file={item.attachment} chat={chat} />
                    ) : undefined
                  }
                />
              </View>
            );
          }}
        />
        {!messages.length ? (
          <View className="absolute inset-0 items-center justify-center" pointerEvents="none">
            <EmptyState title={t(looking ? 'allo.inbox.noMatches' : 'allo.inbox.empty')} />
          </View>
        ) : null}
      </ChatBackground>
      <Notice message={error || files.error} />
      {selected ? (
        <View className="flex-row flex-wrap items-center justify-center gap-1 p-2">
          {canReply && !selected.pending
            ? emoji.map((key) => (
                <Button key={key} appearance="plain" onPress={() => react(selected, key)}>
                  {key}
                </Button>
              ))
            : null}
          {selected.text ? (
            <Button
              appearance="plain"
              onPress={() =>
                void run(async () => {
                  await setStringAsync(selected.text);
                  select(undefined);
                })
              }
            >
              {t('allo.inbox.copySelection')}
            </Button>
          ) : null}
          {selected.text && !request ? (
            <Button appearance="plain" onPress={() => showForward(true)}>
              {t('allo.inbox.forward')}
            </Button>
          ) : null}
          <Button appearance="plain" onPress={() => select(undefined)}>
            {t('allo.inbox.cancelSelection')}
          </Button>
        </View>
      ) : null}
      {row?.request ? (
        <View className="items-center gap-2 p-4">
          <Notice message="allo.requests.barHint" />
          <View className="flex-row gap-2">
            <Button appearance="plain" onPress={() => details(true)}>
              {t('allo.requests.block')}
            </Button>
            <Button
              disabled={busy}
              onPress={() => void run(() => chat.accept(row.id), 'allo.requests.failed')}
            >
              {t('allo.requests.accept')}
            </Button>
          </View>
        </View>
      ) : canReply ? (
        <ChatComposer
          value={text}
          onValueChange={(value) => {
            setError('');
            edit(value);
          }}
          disabled={busy || files.busy}
          placeholder={t('allo.send.message')}
          onSend={send}
          onAttachPress={row?.groupId ? files.pick : undefined}
          attachments={files.items}
          onRemoveAttachment={files.remove}
          canSend={Boolean(text.trim() || files.items.length)}
          labels={{ send: t('allo.send.send'), attach: t('allo.inbox.attach') }}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}
