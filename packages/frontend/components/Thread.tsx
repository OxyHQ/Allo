import { useEffect, useState, useRef } from 'react';
import { FlatList, View, KeyboardAvoidingView, Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import { setStringAsync } from 'expo-clipboard';
import { ChatHeader, ChatBackground, PinnedMessageBar } from '@oxy.so/bloom/chat-screen';
import { ChatSearchField } from '@oxy.so/bloom/chat-list';
import { ChatComposer } from '@oxy.so/bloom/chat-composer';
import { MessageBubble, DateSeparator, type MessageReaction } from '@oxy.so/bloom/message-bubble';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { Button } from '@oxy.so/bloom/button';
import { usePeople } from '@/lib/people/usePeople';
import { useTask } from '@/lib/requests';
import type { Conversation, Message, Reaction } from '@/lib/chat/record';
import { chatPath } from '@/lib/links';
import { router } from 'expo-router';
import { useMailbox } from './Mailbox';
import { folded } from '@/lib/chat/mailbox';
import { useChats } from './Session';
import { ThreadDetails } from './ThreadDetails';
import { Notice, home } from './State';
import { AttachmentLink, useAttachments } from './Attachments';
import { useVoiceMessage } from './VoiceMessage';
import { NewChat } from './NewChat';
import { useCalls } from './calls/Calls';
import { callLabel } from '@/lib/calls/log';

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
  const calls = useCalls();
  const { folders, update, drafts } = useMailbox();
  const draftKey = row?.group ? row.id : peer;
  const [text, edit] = useState(() => {
    const previous = drafts.get(draftKey) ?? '';
    return initial && initial !== previous
      ? [previous, initial].filter(Boolean).join('\n')
      : previous;
  });
  useEffect(() => {
    if (text) drafts.set(draftKey, text);
    else drafts.delete(draftKey);
  }, [drafts, draftKey, text]);
  const [query, search] = useState('');
  const [looking, showSearch] = useState(false);
  const [info, details] = useState(false);
  const [selected, select] = useState<Message>();
  const [forward, showForward] = useState(false);
  const { busy, error, run, setError } = useTask();
  const voice = useVoiceMessage(chat, row?.groupId ? row.id : undefined, calls.active);
  const files = useAttachments(chat, row?.groupId ? row.id : undefined);
  const messages = state.messages
    .filter(
      (item) =>
        item.conversationId === row?.id &&
        (!query ||
          folded(item.text || callLabel(t, item, chat?.accountId ?? '')).includes(folded(query)) ||
          folded(item.attachment?.name ?? '').includes(folded(query))),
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

  const callable =
    state.connected &&
    !voice.active &&
    row?.groupId &&
    !row.request &&
    !row.channelId &&
    !row.peerLeft &&
    row.peer !== chat.accountId &&
    calls.start;
  const canReply = !row?.request && !row?.channelId;
  const pinned =
    row && !row.request
      ? messages.find((item) => !item.pending && item.id === folders.messagePins[row.id])
      : undefined;
  const send = (value: string) => {
    if (voice.active) return;
    if ((!value.trim() && !files.items.length) || !canReply || busy) return;
    if (value.trim().length > 65536) return setError('allo.send.tooLong');
    void run(async () => {
      if (files.items.length) await files.send(value);
      else if (id && row?.groupId) await chat.reply(value.trim(), id);
      else {
        const sent = await chat.send(value.trim(), peer);
        if (!sent.startsWith('pending:')) router.replace(chatPath(sent));
      }
      drafts.delete(draftKey);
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
        onPressCall={callable && row ? () => callable(row.id, 'voice') : undefined}
        onPressVideoCall={callable && row ? () => callable(row.id, 'video') : undefined}
        callLabel={t('calls.voice')}
        videoCallLabel={t('calls.video')}
        onPressHeader={row && !voice.active ? () => details(true) : undefined}
        onPressMore={row && !voice.active ? () => details(true) : undefined}
        connecting={!state.connected}
        onPressSearch={() => {
          search('');
          showSearch(!looking);
        }}
      />
      {pinned ? (
        <PinnedMessageBar
          pins={[
            {
              id: pinned.id,
              preview:
                pinned.text ||
                callLabel(t, pinned, chat.accountId) ||
                pinned.attachment?.name ||
                t('allo.inbox.pinnedMessage'),
            },
          ]}
          onPressPin={() =>
            timeline.current?.scrollToIndex({ index: messages.indexOf(pinned), viewPosition: 0.5 })
          }
          dismissIcon="unpin"
          dismissLabel={t('allo.inbox.unpinMessage')}
          onDismiss={() => update({ type: 'message', id: pinned.conversationId, event: pinned.id })}
        />
      ) : null}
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
                  text={item.text || callLabel(t, item, chat.accountId)}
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
                  onLongPress={
                    voice.active
                      ? undefined
                      : () => select(item.id === selected?.id ? undefined : item)
                  }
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
      <Notice message={error || files.error || voice.error} />
      {selected ? (
        <View className="flex-row flex-wrap items-center justify-center gap-1 p-2">
          {canReply && !selected.pending
            ? emoji.map((key) => (
                <Button key={key} appearance="plain" onPress={() => react(selected, key)}>
                  {key}
                </Button>
              ))
            : null}
          {!selected.pending && !request ? (
            <Button
              appearance="plain"
              onPress={() => {
                update({ type: 'message', id: selected.conversationId, event: selected.id });
                select(undefined);
              }}
            >
              {t(pinned?.id === selected.id ? 'allo.inbox.unpinMessage' : 'allo.inbox.pinMessage')}
            </Button>
          ) : null}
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
          {selected.text && !request && !voice.active ? (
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
          recorder={voice.controls}
          onMicPress={
            !calls.active && row?.groupId && !files.items.length ? voice.start : undefined
          }
          onAttachPress={row?.groupId ? files.pick : undefined}
          attachments={files.items}
          onRemoveAttachment={files.remove}
          canSend={Boolean(text.trim() || files.items.length)}
          labels={{
            mic: t('allo.voice.record'),
            send: t('allo.send.send'),
            attach: t('allo.inbox.attach'),
          }}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}
