import { useAlloHost } from '../lib/host';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { useContainerWidth } from '@oxy.so/bloom/hooks';
import { useTranslation } from 'react-i18next';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { List } from '@oxy.so/bloom/list';
import {
  ChatBackground,
  ChatSplitLayout,
  CHAT_SPLIT_BREAKPOINT,
  CHAT_LIST_PANE_WIDTH,
  CHAT_INFO_PANE_WIDTH,
} from '@oxy.so/bloom/chat-screen';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { usePeople } from '@/lib/people/usePeople';
import { conversationTarget, validId } from '@/lib/links';
import type { Conversation } from '@/lib/chat/record';
import { mailboxAccounts, previewRoom, groupTitle } from '@/lib/chat/mailbox';
import { useMailbox } from './Mailbox';
import { useChats } from './Session';
import { Inbox } from './Inbox';
import { Thread } from './Thread';
import { ThreadDetails } from './ThreadDetails';
import { ConversationPhotos } from './ConversationPhotos';

// Allow a 352 px reading column and the two shared dividers beside the inspector.
const INSPECTOR_BREAKPOINT = CHAT_LIST_PANE_WIDTH + CHAT_INFO_PANE_WIDTH + 354;

type Props = { id?: string; focus?: string; initial?: string };
export function Workspace(props: Props) {
  const { width, onLayout } = useContainerWidth();
  return (
    <View className="flex-1 min-h-0 min-w-0" onLayout={onLayout}>
      {width === null ? <List loading /> : <WorkspaceContent {...props} width={width} />}
    </View>
  );
}

// A chat can occupy just one panel in a larger application.
function WorkspaceContent({ id, focus, initial, width }: Props & { width: number }) {
  const { t } = useTranslation();
  const { navigate, home } = useAlloHost();
  const current = useRef(id);
  const wide = width >= CHAT_SPLIT_BREAKPOINT;
  const visible = useScreenVisible();
  const { chat, state } = useChats();
  const { folders, folder, drafts } = useMailbox();
  const [preview, remember] = useState<string>();
  const [info, inspect] = useState<{ id: string; member?: string }>();
  const [recording, setRecording] = useState(false);
  const [hidden, hideList] = useState(false);
  const conversations = useMemo(
    () => state.conversations.filter((row) => !row.channelId),
    [state.conversations],
  );
  const accounts = useMemo(() => mailboxAccounts(conversations, id), [conversations, id]);
  const people = usePeople(accounts);
  const selected = id
    ? (conversations.find((row) => row.id === id) ??
      conversations.find((row) => !row.group && row.peer === id))
    : wide && folder === 'all'
      ? previewRoom(conversations, folders, preview, (key) => drafts.composing(key))
      : undefined;
  const inspected = info && conversations.find((row) => row.id === info.id);
  const shown = id ?? selected?.id;
  const title = (row: Conversation) =>
    row.group
      ? groupTitle(row, chat?.accountId, people.name, t('allo.group.untitled'))
      : people.name(row.peer);

  useEffect(() => {
    if (wide && !id && selected) remember(selected.id);
  }, [wide, id, selected]);
  useLayoutEffect(() => {
    if (current.current === id) return;
    current.current = id;
    inspect(undefined);
    hideList(false);
    setRecording(false);
  }, [id]);
  useEffect(() => {
    if (!wide || !shown) hideList(false);
  }, [wide, shown]);
  const open = (next: string) => {
    inspect(undefined);
    if (id && (next === selected?.id || next === id || next === selected?.peer)) return;
    navigate(conversationTarget(next), id && wide ? 'replace' : 'push');
  };
  const details = (room: string, member?: string) => {
    if (recording) return;
    inspect((last) =>
      last?.id === room && last.member === member ? undefined : { id: room, member },
    );
  };
  const splitAt = inspected ? INSPECTOR_BREAKPOINT : CHAT_SPLIT_BREAKPOINT;
  const listVisible = visible && !hidden && (width >= splitAt || (!id && !inspected));
  const list = (
    <Inbox
      rows={conversations}
      people={people}
      title={title}
      selected={selected?.id}
      active={!inspected && !id && listVisible}
      listVisible={listVisible}
      inspect={recording ? undefined : details}
      open={open}
      archived={(rooms) => {
        if (rooms.some((room) => room.id === inspected?.id)) inspect(undefined);
        if (rooms.some((room) => room.id === selected?.id)) {
          remember(undefined);
          if (id) home();
        }
      }}
    />
  );
  if (!chat) return <List loading />;

  const inspector = inspected && {
    row: inspected,
    people,
    title: title(inspected),
    initialMember: info?.member,
    close: () => inspect(undefined),
    onMessage: open,
  };
  return (
    <ConversationPhotos
      chat={chat}
      scope={JSON.stringify([shown, inspected?.id, info?.member])}
      messages={state.messages}
    >
      <ChatSplitLayout
        list={list}
        pane={inspected ? 'info' : id || hidden ? 'conversation' : 'list'}
        breakpoint={splitAt}
        compact={hidden || undefined}
        info={
          inspector ? (
            <ThreadDetails key={`${inspector.row.id}/${info?.member ?? ''}`} {...inspector} />
          ) : undefined
        }
        testID="allo-workspace"
      >
        {shown ? (
          selected || (validId(shown) && people.person(shown)) ? (
            <Thread
              key={shown}
              row={selected}
              title={selected ? title(selected) : people.name(shown)}
              peer={selected?.peer ?? shown}
              people={people}
              focus={focus}
              initial={initial}
              active={visible && !inspected}
              wide={wide}
              preview={!id}
              showList={() => {
                inspect(undefined);
                hideList((value) => !value);
              }}
              onInspect={details}
              onRecording={setRecording}
              open={open}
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
            <EmptyState title="Allo" description={t('allo.inbox.choose')} />
          </ChatBackground>
        )}
      </ChatSplitLayout>
    </ConversationPhotos>
  );
}
