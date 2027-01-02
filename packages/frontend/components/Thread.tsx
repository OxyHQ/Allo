import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  FlatList,
  View,
  KeyboardAvoidingView,
  Platform,
  type FlatListProps,
  type TextInput,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import { setStringAsync } from 'expo-clipboard';
import {
  ChatHeader,
  ChatBackground,
  PinnedMessageBar,
  ScrollToBottomButton,
} from '@oxy.so/bloom/chat-screen';
import { ChatSearchField } from '@oxy.so/bloom/chat-list';
import { SystemMessage } from '@oxy.so/bloom/message-bubble';
import { Button } from '@oxy.so/bloom/button';
import { Text } from '@oxy.so/bloom/typography';
import { confirm } from '@oxy.so/bloom/surfaces';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@oxy.so/bloom/dropdown-menu';
import { RiSideBarLine } from '@oxy.so/bloom/icons/RiSideBarLine';
import { RiMoreLine } from '@oxy.so/bloom/icons/RiMoreLine';
import { RiCloseLine } from '@oxy.so/bloom/icons/RiCloseLine';
import { RiArrowUpSLine } from '@oxy.so/bloom/icons/RiArrowUpSLine';
import { RiArrowDownSLine } from '@oxy.so/bloom/icons/RiArrowDownSLine';
import type { usePeople } from '@/lib/people/usePeople';
import { useTask } from '@/lib/requests';
import type { Conversation, Message } from '@/lib/chat/record';
import { callLabel } from '@/lib/calls/log';
import { rememberEmoji } from '@/lib/chat/emoji';
import {
  buildTimeline,
  incomingSince,
  excerpt,
  matchingTurns,
  searchResult,
  retainedSelection,
  selectionText,
  threadClock,
  TurnArrivals,
  turnPreview,
  turnText,
  type Turn,
} from '@/lib/chat/timeline';
import { isPhoto } from '@/lib/files/photos';
import { useMailbox } from './Mailbox';
import { useChats } from './Session';
import { Notice, home } from './State';
import { saveAttachment, useAttachments } from './Attachments';
import { useVoiceMessage } from './VoiceMessage';
import { useCalls } from './calls/Calls';
import { ChatPortrait } from './ChatPortrait';
import { EmojiPanel, ForwardPicker } from './ChatTools';
import { ChatTurn } from './ChatTurn';
import { ThreadComposer } from './ThreadComposer';
import { useTurnFocus } from './useTurnFocus';
import { useChatBack } from './useChatBack';

interface Props {
  row?: Conversation;
  title: string;
  peer: string;
  people: ReturnType<typeof usePeople>;
  focus?: string;
  initial?: string;
  active: boolean;
  wide: boolean;
  preview: boolean;
  showList: () => void;
  onInspect: (room: string, member?: string) => void;
  onRecording: (active: boolean) => void;
  open: (room: string) => void;
}

export function Thread({
  row,
  title,
  peer,
  people,
  focus,
  initial,
  active,
  wide,
  preview,
  showList,
  onInspect,
  onRecording,
  open,
}: Props) {
  const { t, i18n } = useTranslation();
  const { chat, state } = useChats();
  const calls = useCalls();
  const { folders, update, drafts, recent } = useMailbox();
  const id = row?.id;
  const account = chat?.accountId ?? '';
  const request = Boolean(row?.request);
  const replies = !request && !row?.channelId;
  const target = replies && row?.groupId ? id : undefined;
  const draft = row?.group ? drafts.for(row.id) : drafts.direct(peer, id);
  const voice = useVoiceMessage(chat, target, calls.active, draft);
  const files = useAttachments(chat, draft, target);
  const { busy, error, run } = useTask();
  const [menu, menuFor] = useState<string>();
  const [picker, reactTo] = useState<string>();
  const [forward, forwardText] = useState('');
  const [selection, select] = useState(new Set<string>());
  const [query, search] = useState<string>();
  const [highlight, reveal] = useState(focus);
  useEffect(() => reveal(focus), [focus]);
  const [width, measure] = useState(320);
  const [away, setAway] = useState<string>();
  const [visible, setVisible] = useState(new Set<string>());
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const live = useRef(true);
  const clock = useMemo(
    () => threadClock(i18n.language, t('allo.thread.today'), t('allo.thread.yesterday')),
    [i18n.language, t],
  );
  const turns = useMemo(
    () => buildTimeline(state.messages, state.reactions, id ?? '', account, clock),
    [state.messages, state.reactions, id, account, clock],
  );
  const history = useMemo(() => turns.map((turn) => turn.message).reverse(), [turns]);
  const selected = useMemo(() => retainedSelection(history, selection), [history, selection]);
  useEffect(() => {
    if (selected !== selection) select(selected);
  }, [selected, selection]);
  const album = useMemo(
    () =>
      history.flatMap((item) =>
        item.attachment && isPhoto(item.attachment) && !item.pending ? [item.attachment] : [],
      ),
    [history],
  );
  const [arrivals] = useState(() => new TurnArrivals(history));
  const [firstUnread] = useState(() => {
    if (!row?.unread) return;
    return history.filter((message) => message.sender !== account).at(-row.unread)?.id;
  });
  const describe = (item: Message) => callLabel(t, item, account);
  const summary = (item: Message) => turnPreview(item, describe(item)) || t('allo.inbox.message');
  const pin = id && replies ? folders.messagePins[id] : undefined;
  const pinned = pin && history.find((item) => item.id === pin && !item.pending);
  const latest = turns[0]?.message.id;
  const looking = query !== undefined;
  const selecting = selected.size > 0;
  const results = matchingTurns(history, query ?? '', describe);
  const match = results.includes(highlight ?? '') ? highlight : results.at(-1);
  const highlightId = looking ? match : highlight;
  const [jump, jumpAgain] = useState(0);
  const { timeline, onScrollToIndexFailed, onContentSizeChange } = useTurnFocus(
    turns,
    highlightId,
    (turn) => turn.message.id,
    jump,
  );
  const newCount = incomingSince(turns, away, account);
  const viewability = useRef<FlatListProps<Turn>['onViewableItemsChanged']>(({ viewableItems }) => {
    setVisible(
      new Set(
        viewableItems
          .filter((row) => row.item.message.attachment)
          .map((row) => row.item.message.id),
      ),
    );
  }).current;
  const openPicker = picker
    ? history.find((item) => item.id === picker && !item.pending)
    : undefined;
  const selectedText = selecting ? selectionText(history, selected, false, describe) : '';
  const transferable = selecting && replies ? selectionText(history, selected, true, describe) : '';
  const clear = () => select(new Set());
  const closeSearch = () => {
    search(undefined);
    reveal(undefined);
  };
  const back = forward
    ? () => forwardText('')
    : openPicker
      ? () => reactTo(undefined)
      : menu
        ? () => menuFor(undefined)
        : selecting
          ? clear
          : looking
            ? closeSearch
            : undefined;
  useChatBack(active ? back : undefined);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    onRecording(voice.active);
    return () => onRecording(false);
  }, [onRecording, voice.active]);
  const unread = row?.unread;
  useEffect(() => {
    if (!id || request || !chat || preview || !active || !unread || away) return;
    void chat.markRead(id).catch(() => console.warn('Allo could not mark a conversation as read'));
  }, [chat, id, request, unread, preview, active, away]);
  if (!chat) return null;
  const callable =
    state.connected &&
    !voice.active &&
    row?.groupId &&
    replies &&
    !row.peerLeft &&
    row.peer !== account &&
    calls.start;
  const inspect = row && !voice.active ? () => onInspect(row.id) : undefined;
  const latestMessage = () => timeline.current?.scrollToOffset({ offset: 0, animated: true });
  const copy = (text: string) => {
    if (!text) return;
    void run(async () => {
      if (!(await setStringAsync(text))) throw new Error('copy_failed');
      clear();
    }, 'actions.failed');
  };
  const forwardTo = (words: string) => {
    if (!words || !replies) return;
    clear();
    forwardText(words);
  };
  const pinMessage = (item: Message) => {
    if (!replies || item.pending || !id) return;
    void run(async () => {
      if (
        pinned &&
        !(await confirm({
          title: t(pinned.id === item.id ? 'chatUI.removePin' : 'chatUI.replacePin'),
          description: t('chatUI.previousPin'),
          confirmLabel: t(
            pinned.id === item.id ? 'allo.inbox.unpinMessage' : 'allo.inbox.pinMessage',
          ),
        }))
      )
        return;
      if (live.current) update({ type: 'message', id, event: item.id, expected: pin });
    }, 'actions.failed');
  };
  const perform = (item: Message, action: string, glyph?: string) => {
    if (action === 'close') {
      menuFor((current) => (current === item.id ? undefined : current));
      return;
    }
    if (!active || voice.active || item.conversationId !== id || !id) return;
    if (action === 'menu') return menuFor(item.id);
    menuFor(undefined);
    if (action === 'select') {
      closeSearch();
      select((previous) => {
        const next = new Set(previous);
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
      return;
    }
    if (action === 'member' && row?.group && row.members.includes(item.sender))
      return onInspect(id, item.sender);
    if (action === 'copy') return copy(turnText(item.text, Boolean(item.attachment)).body);
    if (action === 'download' && item.attachment) {
      const file = item.attachment;
      return void run(
        () => saveAttachment(chat, file, () => live.current),
        'allo.attachment.notOpened',
      );
    }
    if (!replies) return;
    if (action === 'reply') {
      closeSearch();
      clear();
      draft.edit({ quote: excerpt(summary(item)) });
      input.current?.focus();
      return;
    }
    if (item.pending) return;
    if (action === 'pin') return pinMessage(item);
    if (action === 'forward')
      return forwardTo(selectionText([item], new Set([item.id]), true, describe));
    if (action === 'attach' && item.attachment) {
      closeSearch();
      files.reattach(item.attachment);
    }
    if (action === 'picker' && target) reactTo(item.id);
    if (action === 'react' && glyph && target) {
      reactTo(undefined);
      rememberEmoji(recent, glyph);
      void run(() => chat.react(item, glyph), 'allo.inbox.reactionFailed');
    }
  };
  const status = request
    ? t('allo.requests.title')
    : row?.group
      ? t('allo.group.count', { count: row.members.length })
      : row && !row.groupId
        ? t('allo.thread.waiting')
        : undefined;
  const voiceCall = callable && row ? () => callable(row.id, 'voice') : undefined;
  const videoCall = callable && row ? () => callable(row.id, 'video') : undefined;
  const searchChat =
    !voice.active && history.length ? () => (looking ? closeSearch() : search('')) : undefined;
  const compact = width < 420;
  const foldCalls = width < 354;
  const find = (step: number) => {
    reveal(searchResult(results, match, step));
    jumpAgain((value) => value + 1);
  };
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'web' ? undefined : 'padding'}
      style={{ flex: 1, minWidth: 0 }}
    >
      <ChatHeader
        title={title}
        avatar={
          row ? (
            <ChatPortrait
              account={account}
              people={people}
              row={row}
              name={title}
              source={people.person(peer)?.avatar}
              size={36}
            />
          ) : undefined
        }
        avatarSource={people.person(peer)?.avatar}
        status={status}
        showBack={!wide}
        backLabel={t('tabs.chats')}
        onPressBack={!wide ? home : undefined}
        onPressCall={foldCalls ? undefined : voiceCall}
        onPressVideoCall={compact ? undefined : videoCall}
        callLabel={t('calls.voice')}
        videoCallLabel={t('calls.video')}
        onPressHeader={inspect}
        openInfoLabel={`${title} · ${t('allo.inbox.info')}`}
        connecting={!state.connected}
        onPressSearch={compact && videoCall ? undefined : searchChat}
        searchLabel={t('allo.thread.search')}
        renderMore={
          compact && videoCall
            ? () => (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      tone="neutral"
                      icon={RiMoreLine}
                      accessibilityLabel={t('allo.inbox.options')}
                    />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent label={t('allo.inbox.options')}>
                    {foldCalls && voiceCall ? (
                      <DropdownMenuItem onPress={voiceCall}>{t('calls.voice')}</DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem onPress={videoCall}>{t('calls.video')}</DropdownMenuItem>
                    {searchChat ? (
                      <DropdownMenuItem onPress={searchChat}>
                        {t('allo.thread.search')}
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              )
            : undefined
        }
        actions={
          wide ? (
            <Button
              tone="neutral"
              icon={RiSideBarLine}
              accessibilityLabel={t('chatUI.toggleList')}
              onPress={showList}
            />
          ) : undefined
        }
        selectionCount={selected.size}
        onClearSelection={clear}
        clearSelectionLabel={t('allo.inbox.cancelSelection')}
        onCopy={selectedText ? () => copy(selectedText) : undefined}
        copyLabel={t('allo.inbox.copySelection')}
        onForward={transferable ? () => forwardTo(transferable) : undefined}
        forwardLabel={t('allo.inbox.forwardSelection')}
        formatSelectionCount={(count) =>
          t(count === 1 ? 'allo.inbox.oneMessage' : 'allo.inbox.messageCount', { count })
        }
      />
      {pinned && !looking && !selecting ? (
        <PinnedMessageBar
          pins={[{ id: pinned.id, preview: summary(pinned) }]}
          onPressPin={() => {
            reveal(pinned.id);
            jumpAgain((value) => value + 1);
          }}
          dismissIcon="unpin"
          dismissLabel={t('allo.inbox.unpinMessage')}
          onDismiss={() => pinMessage(pinned)}
        />
      ) : null}
      {looking ? (
        <View className="gap-1 px-3 pb-2">
          <ChatSearchField
            value={query}
            onChangeText={(value) => {
              search(value);
              reveal(undefined);
            }}
            placeholder={t('allo.thread.search')}
            autoFocus
            onSubmit={() => find(-1)}
          />
          <View className="flex-row items-center">
            <View className="flex-1">
              <Text variant="caption-1-regular" accessibilityLiveRegion="polite">
                {match
                  ? t('chatUI.match', { index: results.indexOf(match) + 1, total: results.length })
                  : query.trim()
                    ? t('allo.inbox.noMatches')
                    : ''}
              </Text>
            </View>
            <Button
              icon={RiArrowUpSLine}
              appearance="plain"
              disabled={!match}
              accessibilityLabel={t('allo.thread.previous')}
              onPress={() => find(-1)}
            />
            <Button
              icon={RiArrowDownSLine}
              appearance="plain"
              disabled={!match}
              accessibilityLabel={t('allo.thread.next')}
              onPress={() => find(1)}
            />
            <Button
              icon={RiCloseLine}
              appearance="plain"
              accessibilityLabel={t('actions.cancel')}
              onPress={closeSearch}
            />
          </View>
        </View>
      ) : null}
      <ChatBackground variant="plain" edgeFade="both" style={{ flex: 1, minHeight: 0 }}>
        <FlatList
          ref={timeline}
          data={turns}
          inverted
          keyExtractor={(turn) => turn.message.id}
          initialNumToRender={18}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          onLayout={(event) => measure(event.nativeEvent.layout.width)}
          onScroll={({ nativeEvent }) => {
            const scrolled = nativeEvent.contentOffset.y > 220;
            setAway((anchor) => (scrolled ? (anchor ?? latest) : undefined));
          }}
          scrollEventThrottle={80}
          onViewableItemsChanged={viewability}
          contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 20 }}
          onScrollToIndexFailed={onScrollToIndexFailed}
          onContentSizeChange={onContentSizeChange}
          renderItem={({ item: turn, index }) => {
            const item = turn.message;
            const author =
              row?.group && item.sender !== account ? people.name(item.sender) : undefined;
            return (
              <ChatTurn
                chat={chat}
                turn={turn}
                arrivals={arrivals}
                author={author}
                portrait={author ? people.person(item.sender)?.avatar : undefined}
                stamp={!index && item.at > 0 ? clock.time(item.at) : undefined}
                album={album}
                width={width}
                visible={active && visible.has(item.id)}
                unread={firstUnread === item.id}
                selected={selected.has(item.id)}
                selecting={selecting}
                highlighted={item.id === highlightId}
                menu={menu === item.id}
                pinned={item.id === pin}
                replies={replies}
                writable={Boolean(target)}
                disabled={busy || voice.active || !active}
                perform={perform}
              />
            );
          }}
        />
        {!turns.length ? (
          <View className="absolute inset-0 items-center justify-center px-6" pointerEvents="none">
            <SystemMessage
              text={
                row?.group ? [title, row.members.map(people.name).join(', ')].join('\n') : title
              }
            />
          </View>
        ) : null}
        {away ? (
          <ScrollToBottomButton
            onPress={latestMessage}
            unreadCount={newCount}
            accessibilityLabel={t(newCount ? 'allo.thread.newMessages' : 'allo.thread.latest')}
            style={{ position: 'absolute', right: 16, bottom: 14 }}
          />
        ) : null}
      </ChatBackground>
      <Notice message={error} />
      {row?.request ? (
        <View className="items-center gap-2 p-4">
          <Notice message="allo.requests.barHint" />
          <View className="flex-row gap-2">
            <Button appearance="plain" onPress={inspect}>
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
      ) : replies ? (
        <View style={{ display: selecting || looking ? 'none' : 'flex' }}>
          <ThreadComposer
            chat={chat}
            row={row}
            peer={peer}
            initial={initial}
            draft={draft}
            input={input}
            files={files}
            voice={voice}
            canRecord={!calls.active}
            active={active && !back}
            onSent={latestMessage}
          />
        </View>
      ) : null}
      {openPicker && target && active ? (
        <EmojiPanel
          reaction
          recent={recent}
          select={(glyph) => perform(openPicker, 'react', glyph)}
          close={() => reactTo(undefined)}
        />
      ) : null}
      {forward && active ? (
        <ForwardPicker people={people} words={forward} open={open} close={() => forwardText('')} />
      ) : null}
    </KeyboardAvoidingView>
  );
}
