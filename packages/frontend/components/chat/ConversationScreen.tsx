import { ConversationReadGate } from '@/lib/allo/ConversationReadGate';
import { ConversationAccessState } from '@/lib/allo/ConversationAccessState';
import { useAlloClient } from '@allo/react';
import type { ContactDraft, PlaceDraft, PollDraft } from '@allo/core';
import {
  useConversation,
  useConversationActions,
  usePresence,
  useSyncState,
  useTimeline,
} from '@allo/react';
import { ComposerIconButton, MessageContextMenu } from '@oxy.so/bloom/chat-composer';
import { RiArrowGoBackLine } from '@oxy.so/bloom/icons/RiArrowGoBackLine';
import { RiDeleteBinLine } from '@oxy.so/bloom/icons/RiDeleteBinLine';
import { RiFileCopyLine } from '@oxy.so/bloom/icons/RiFileCopyLine';
import { RiInformationLine } from '@oxy.so/bloom/icons/RiInformationLine';
import { RiMore2Line } from '@oxy.so/bloom/icons/RiMore2Line';
import { RiPencilLine } from '@oxy.so/bloom/icons/RiPencilLine';
import { RiPushpinLine } from '@oxy.so/bloom/icons/RiPushpinLine';
import { RiSearchLine } from '@oxy.so/bloom/icons/RiSearchLine';
import type { MessageBubbleLabels, MessageListItem } from '@oxy.so/bloom/message-bubble';
import { useScreenBack } from '@oxy.so/bloom/screen';
import { toast } from '@oxy.so/bloom/toast';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';

import {
  Composer,
  type ComposerTarget,
  type Mentionable,
} from '@/components/chat/composer/Composer';
import { MediaViewer, type MediaViewerHandle } from '@/components/chat/media/MediaViewer';
import { hasMessageMedia, MessageMedia } from '@/components/chat/media/MessageMedia';
import { messageMediaFit } from '@/lib/chat/mediaFit';
import { stickerDraftOf } from '@/lib/chat/stickerRef';
import type { Sticker } from '@oxy.so/stickers';
import { Transcript } from '@/components/chat/transcript/Transcript';
import { useConversationSounds } from '@/components/chat/useConversationSounds';
import { useChatContext } from '@/hooks/useChatContext';
import { useInfoPane, useSplitLayout } from '@/hooks/useSplitLayout';
import { collectViewerItems } from '@/lib/chat/attachmentViewer';
import type { PickedAttachments } from '@/lib/chat/attachments';
import {
  composerNotice,
  conversationAvatar,
  conversationFaces,
  conversationHeaderTitle,
  firstUnreadId,
  pinnedMessages,
  previewText,
  transcriptItems,
  unreachableCopy,
} from '@/lib/chat/model';
import { toUpload } from '@/lib/chat/upload';
import { presenceDot, presenceLine } from '@/lib/presence';

import { useChatPaneStore } from '@/stores/chatPaneStore';
import { readDraft, useDraftStore } from '@/stores/draftStore';
import { logger } from '@/utils/logger';
import { confirm } from '@oxy.so/bloom/surfaces';

import {
  AvatarGroup as LAvatarGroup,
  Embed,
  Header,
  VStack,
  toElement,
} from '@oxy.so/bloom-language';
import {
  ChatBackground as LChatBackground,
  ChatHeader as LChatHeader,
  ChatSearchField as LChatSearchField,
  PinnedMessageBar as LPinnedMessageBar,
} from '@oxy.so/bloom-language/chat';
import { screen } from '@oxy.so/bloom-language/router';

/** What this screen does to a message it is pointed at. */
interface MessageActions {
  reply: (id: string) => void;
  edit: (id: string) => void;
  remove: (id: string) => void;
  pin: (id: string, pinned: boolean) => void;
  react: (id: string, emoji: string) => void;
  vote: (id: string, optionIds: string[]) => void;
  openMedia: (id: string) => void;
  /** A card that names an Oxy account: open the conversation with them. */
  messageAccount: (accountId: string) => void;
}

/** A readable measure for a bubble once the conversation has a pane to itself. */
const WIDE_BUBBLE_MAX_WIDTH = 560;

/** Allo's doodle wallpaper: a seamless 540 x 981 tile, drawn a phone's width across. */
const WALLPAPER = {
  source: require('@/assets/images/chat-wallpaper.png'),
  width: 360,
  height: 654,
};

/**
 * One conversation: its header, its messages and the composer.
 *
 * `draft` is text to start the composer with (`/c/:id?text=`); it is only ever
 * put in the field, never sent. Taken on mount and kept here, above the read
 * gate, because the route drops it from the URL straight away while the gate
 * may not render the composer until later. Without one, the composer opens with
 * what was typed here and not sent (`stores/draftStore.ts`, in memory), and
 * keeps that up to date as the field changes; sending empties it.
 */
export const ConversationScreen = screen(function ConversationScreen({
  conversationId,
  draft = '',
}: {
  conversationId: string;
  draft?: string;
}) {
  const [initialDraft] = useState(draft);
  // The transcript and the composer own their scrolling and the keyboard; the
  // Screen is what tells everything below whether the reader can see it.
  return Embed(
    <ConversationReadGate conversationId={conversationId}>
      <AuthorizedConversationScreen conversationId={conversationId} draft={initialDraft} />
    </ConversationReadGate>,
  )
    .header(false)
    .screenScroll('none');
});

function AuthorizedConversationScreen({
  conversationId,
  draft,
}: {
  conversationId: string;
  draft: string;
}) {
  const client = useAlloClient();
  const router = useRouter();
  const back = useScreenBack();
  const split = useSplitLayout();
  // Below the third column the info is a route of its own, so the press always lands somewhere.
  const infoBeside = useInfoPane();
  const { t } = useTranslation();
  const toggleInfo = useChatPaneStore((state) => state.toggleInfo);
  const sync = useSyncState();
  const { leave } = useConversationActions();
  const view = useConversation(conversationId);
  const timeline = useTimeline(conversationId);
  const ctx = useChatContext(view?.memberAccountIds ?? []);
  // What the composer opens with: a link's `?text=` when there is one (asked
  // for just now), else whatever was typed here and not sent. Read once.
  const me = ctx.me;
  const [startDraft] = useState(() => draft || readDraft(me, conversationId));
  const setDraft = useDraftStore((state) => state.setDraft);
  const onDraftChange = useCallback(
    (text: string) => {
      if (me) setDraft(me, conversationId, text);
    },
    [conversationId, me, setDraft],
  );
  const viewer = useRef<MediaViewerHandle>(null);
  const [target, setTarget] = useState<ComposerTarget | null>(null);
  // Searching filters the loaded history: this device has no other history to search.
  const [search, setSearch] = useState<string | null>(null);
  /** The message whose actions are open. One menu for the screen, as Bloom draws one. */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  /** Which pin the bar is showing, and whether it was dismissed for this visit. */
  const [pinIndex, setPinIndex] = useState(0);
  const [pinsHidden, setPinsHidden] = useState(false);
  const isGroup = view?.kind === 'group';

  // Where "unread messages" goes is decided once, from the count as the
  // conversation opened; the read receipt below zeroes it straight after.
  const [unreadAnchor, setUnreadAnchor] = useState<string | undefined | null>(null);
  const { items, markRead } = timeline;
  useConversationSounds(items);
  if (unreadAnchor === null && items.length > 0)
    setUnreadAnchor(firstUnreadId(items, view?.unreadCount ?? 0));

  // Whatever is on screen has been read. The SDK sends one receipt per advance
  // and nothing when nothing is new, so this is safe on every change.
  useEffect(() => {
    if (items.length === 0) return;
    markRead().catch((error: unknown) => logger.warn('[Conversation] read receipt failed', error));
  }, [items, markRead]);

  // Somebody here has not set up Allo: a note above the composer, and a name for the held clock.
  const unreachable = useMemo(() => (view ? unreachableCopy(view, ctx) : null), [view, ctx]);
  const rows = useMemo(
    () =>
      transcriptItems(items, ctx, {
        isGroup,
        firstUnreadId: unreadAnchor ?? undefined,
        holdLabel: unreachable?.hold,
        bubbleMaxWidth: split ? WIDE_BUBBLE_MAX_WIDTH : undefined,
        stalledLabel: t('chat.hold.stalled'),
      }),
    [items, ctx, isGroup, unreadAnchor, unreachable, split, t],
  );
  const sources = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  // A DM's other account is the one presence this screen draws. A group's
  // members are not watched: a header cannot say anything useful about eight
  // dots, and watching them would tell the server about a screen that shows
  // nothing of the sort.
  const other = view?.kind === 'dm' ? view.memberAccountIds.find((id) => id !== ctx.me) : undefined;
  const watched = useMemo(() => (other ? [other] : []), [other]);
  const presence = usePresence(watched);
  const pins = useMemo(() => pinnedMessages(items, ctx), [items, ctx]);

  const matches = useMemo(() => {
    const needle = search?.trim().toLocaleLowerCase();
    if (!needle) return rows;
    return rows.filter((row) => row.text?.toLocaleLowerCase().includes(needle));
  }, [rows, search]);

  /** Who `@` offers: the group's other members, named by the people layer. */
  const mentionables = useMemo<Mentionable[]>(() => {
    if (!isGroup) return [];
    return (view?.memberAccountIds ?? [])
      .filter((id) => id !== ctx.me)
      .map((id) => {
        const person = ctx.person(id);
        return {
          id,
          label: person?.displayName ?? '',
          handle: person?.handle,
          avatar: person?.avatar,
        };
      })
      .filter((person) => person.label !== '');
  }, [ctx, isGroup, view?.memberAccountIds]);

  const bubbleLabels = useMemo<Partial<MessageBubbleLabels>>(
    () => ({
      deleted: t('message.deleted'),
      replyTo: t('message.replyTo'),
      addReaction: t('message.addReaction'),
      pending: t('message.pending'),
      failed: t('message.failed'),
      selected: t('message.selected'),
      retry: t('message.retry'),
    }),
    [t],
  );

  // The actions read the latest timeline through a ref, so they keep one
  // identity for the screen's life and a new message does not re-render every row.
  const latest = useRef({ items, sources, ctx });
  useEffect(() => {
    latest.current = { items, sources, ctx };
  }, [items, sources, ctx]);
  const { remove, react, setPinned, vote } = timeline;

  const actions = useMemo<MessageActions>(
    () => ({
      reply: (id) => {
        const source = latest.current.sources.get(id);
        if (!source) return;
        const who = source.isOwn
          ? t('chat.you')
          : (latest.current.ctx.person(source.senderAccountId)?.displayName ?? '');
        setTarget({ kind: 'reply', id, title: who, preview: previewText(source, t) });
      },
      edit: (id) => {
        const source = latest.current.sources.get(id);
        if (source?.content.kind !== 'text') return;
        setTarget({ kind: 'edit', id, body: source.content.body, preview: source.content.body });
      },
      remove: (id) => {
        void confirm({
          title: t('message.delete'),
          description: t('message.deleteConfirm'),
          confirmLabel: t('message.delete'),
          cancelLabel: t('common.cancel'),
          destructive: true,
        }).then((ok) => {
          if (!ok) return;
          remove(id).catch((error: unknown) => {
            logger.error('[Conversation] delete failed', error);
            toast.error(t('error.chat.delete_failed'));
          });
        });
      },
      react: (id, emoji) => {
        react(id, emoji).catch((error: unknown) =>
          logger.warn('[Conversation] reaction failed', error),
        );
      },
      pin: (id, pinned) => {
        setPinned(id, pinned).catch((error: unknown) => {
          logger.error('[Conversation] pin failed', error);
          toast.error(t('message.pinFailed'));
        });
      },
      vote: (id, optionIds) => {
        vote(id, optionIds).catch((error: unknown) => {
          logger.error('[Conversation] vote failed', error);
          toast.error(t('poll.voteFailed'));
        });
      },
      openMedia: (id) => {
        const item = collectViewerItems(latest.current.items).find(
          (candidate) => candidate.key === id,
        );
        if (item) viewer.current?.open(item);
      },
      messageAccount: (accountId) => router.push(`/c/${accountId}`),
    }),
    [react, remove, router, setPinned, t, vote],
  );

  const { edit, send, sendMedia, setTyping, loadOlder } = timeline;
  /**
   * What `MessageList` draws: the projection, plus this screen's gestures and
   * the media node a bubble carries. Built here rather than in a component of
   * our own, because Bloom's list renders the bubbles itself.
   */
  const listItems = useMemo<MessageListItem[]>(
    () =>
      matches.map((row) => {
        const source = sources.get(row.id);
        const content = source?.content;
        const settled =
          source !== undefined && source.sendState !== 'pending' && source.sendState !== 'failed';
        return {
          ...row,
          media:
            content && hasMessageMedia(content) ? (
              <MessageMedia
                content={content}
                tone={row.direction}
                onOpen={() => actions.openMedia(row.id)}
                onVote={(optionIds) => actions.vote(row.id, optionIds)}
                onMessageAccount={actions.messageAccount}
              />
            ) : undefined,
          mediaFit: messageMediaFit(content),
          onLongPress: content && content.kind !== 'deleted' ? () => setMenuFor(row.id) : undefined,
          onContextMenu:
            content && content.kind !== 'deleted' ? () => setMenuFor(row.id) : undefined,
          onToggleReaction: settled ? (emoji: string) => actions.react(row.id, emoji) : undefined,
          onSwipeReply: settled ? () => actions.reply(row.id) : undefined,
        };
      }),
    [actions, matches, sources],
  );

  /** The actions the open message allows, in the order a reader expects them. */
  const menuSource = menuFor ? sources.get(menuFor) : undefined;
  const menuItems = useMemo(() => {
    if (!menuSource) return [];
    const settled = menuSource.sendState !== 'pending' && menuSource.sendState !== 'failed';
    const entries = [];
    if (settled) entries.push({ id: 'reply', label: t('message.reply'), icon: RiArrowGoBackLine });
    if (menuSource.content.kind === 'text')
      entries.push({ id: 'copy', label: t('message.copy'), icon: RiFileCopyLine });
    if (menuSource.isOwn && settled && menuSource.content.kind === 'text') {
      entries.push({ id: 'edit', label: t('message.edit'), icon: RiPencilLine });
    }
    if (settled) {
      entries.push({
        id: menuSource.pinned ? 'unpin' : 'pin',
        label: menuSource.pinned ? t('message.unpin') : t('message.pin'),
        icon: RiPushpinLine,
      });
    }
    if (menuSource.isOwn && settled) {
      entries.push({
        id: 'delete',
        label: t('message.delete'),
        icon: RiDeleteBinLine,
        variant: 'destructive' as const,
        separated: true,
      });
    }
    return entries;
  }, [menuSource, t]);

  const sendText = useCallback(
    async (text: string, composing: ComposerTarget | null) => {
      try {
        if (composing?.kind === 'edit') await edit(composing.id, text);
        else await send(text, { replyTo: composing?.kind === 'reply' ? composing.id : undefined });
      } catch (error) {
        logger.error('[Conversation] send failed', error);
        toast.error(t('error.chat.send_failed'));
        throw error;
      }
    },
    [edit, send, t],
  );

  const sendAttachments = useCallback(
    async (attachments: PickedAttachments) => {
      for (const attachment of attachments) {
        try {
          const { bytes, meta } = await toUpload(attachment);
          await sendMedia(bytes, meta);
        } catch (error) {
          logger.error('[Conversation] attachment failed', error);
          toast.error(t('error.chat.send_failed'));
        }
      }
    },
    [sendMedia, t],
  );

  /**
   * A poll, a place and a card each go as their own message, so all three are
   * the same shape: send it, and say so when it does not go out.
   */
  const { sendPoll, sendLocation, sendContact, sendSticker } = timeline;
  const sendOne = useCallback(
    async (send: () => Promise<string>) => {
      try {
        await send();
      } catch (error) {
        logger.error('[Conversation] send failed', error);
        toast.error(t('error.chat.send_failed'));
        throw error;
      }
    },
    [t],
  );
  const onSendPoll = useCallback(
    (poll: PollDraft) => sendOne(() => sendPoll(poll)),
    [sendOne, sendPoll],
  );
  const onSendPlace = useCallback(
    (place: PlaceDraft) => sendOne(() => sendLocation(place)),
    [sendLocation, sendOne],
  );
  const onSendContact = useCallback(
    (contact: ContactDraft) => sendOne(() => sendContact(contact)),
    [sendContact, sendOne],
  );
  const onSendSticker = useCallback(
    (sticker: Sticker) => sendOne(() => sendSticker(stickerDraftOf(sticker))),
    [sendSticker, sendOne],
  );

  const onTyping = useCallback(
    (on: boolean) => {
      setTyping(on).catch(() => {
        // A typing notice that does not go out is not worth a toast.
      });
    },
    [setTyping],
  );
  const onLoadOlder = useCallback(() => void loadOlder(), [loadOlder]);

  const confirmLeave = useCallback(async () => {
    const ok = await confirm({
      title: isGroup ? t('chat.leave.group') : t('chat.leave.conversation'),
      description: t('chat.leave.confirm'),
      confirmLabel: t('chat.leave.action'),
      cancelLabel: t('common.cancel'),
      destructive: true,
    });
    if (!ok) return;
    try {
      await leave(conversationId);
      router.replace('/');
    } catch (error) {
      logger.error('[Conversation] leave failed', error);
      toast.error(t('chat.leave.failed'));
    }
  }, [conversationId, isGroup, leave, router, t]);

  if (!view) return null;
  if (view.access && view.access !== 'allowed')
    return toElement(
      VStack(
        Header(t('supervision.conversation'))
          .onBack(split ? undefined : back)
          .inPage(),
        Embed(
          <ConversationAccessState
            state={view.access}
            onRetry={() => {
              void client.conversations.refresh().catch(() => undefined);
            }}
          />,
        ),
      )
        .frame({ minHeight: 'none' })
        .grow(),
    );

  const toggleSearch = () => setSearch((current) => (current === null ? '' : null));
  const openInfo = () => (infoBeside ? toggleInfo() : router.push(`/c/${conversationId}/info`));
  /**
   * Opens the call screen, which is the ONE place that dials.
   *
   * It used to dial here as well, and the screen dialled again when it mounted
   * and saw no session yet — `start()` is asynchronous, so the screen arrives
   * before the server has answered. That placed TWO calls per press: one rang
   * out while the other was being answered. One dialler, and the mode travels
   * in the route so the screen knows which button was pressed.
   */
  const startCall = (mode: 'voice' | 'video') => {
    const peers = view.memberAccountIds.filter((id) => id !== ctx.me);
    if (peers.length === 0) return;
    router.push(`/c/${conversationId}/call?mode=${mode}`);
  };
  const title = conversationHeaderTitle(view, ctx);
  const members = view.memberAccountIds.length;
  const otherPerson = other ? ctx.person(other) : undefined;
  const handle = otherPerson?.handle;
  const faces = conversationFaces(view, ctx);
  const notice = composerNotice(view, t);

  return toElement(
    VStack(
      // The header and the composer carry the safe area as padding.
      VStack(
        LChatHeader(title, {
          marker: otherPerson?.verified ? 'verified' : undefined,
          markerLabel: otherPerson?.verified ? t('profile.verified') : undefined,
          avatar: faces
            ? LAvatarGroup(faces.map((face) => ({ ...face, uri: face.source })))
                .layout('conversation')
                .size('xl')
            : undefined,
          avatarSource: faces ? undefined : conversationAvatar(view, ctx),
          avatarName: title,
          status: isGroup
            ? t('chat.members', { count: members })
            : // Presence when there is any, the handle when there is not: a
              // header that says nothing is worse than one that says who.
              ((other
                ? presenceLine(presence.of(other), { t, locale: ctx.locale, now: ctx.now })
                : undefined) ?? (handle ? `@${handle}` : undefined)),
          presence: other ? presenceDot(presence.of(other)) : undefined,
          typingLabel: timeline.typing ? t('chat.typing.someone') : undefined,
          connecting: sync === 'offline',
          connectingLabel: t('chat.connecting'),
          // Beside the list there is nothing to go back to on screen.
          onPressBack: split ? undefined : back,
          showBack: !split,
          backLabel: t('common.back'),
          onPressCall: () => startCall('voice'),
          onPressVideoCall: () => startCall('video'),
          callLabel: t('calls.voice'),
          videoCallLabel: t('calls.video'),
          // A phone's header is narrow: search goes in the menu, so the name and
          // "last seen" keep the room. Beside the list the button stays.
          onPressSearch: split ? toggleSearch : undefined,
          searchLabel: t('chat.info.search'),
          onPressHeader: openInfo,
          openInfoLabel: t('chat.info.open'),
          // Bloom calls this itself, so it returns an element (no language slot takes a render function).
          renderMore: () => (
            <MessageContextMenu
              label={t('chat.actions')}
              reactions={false}
              items={[
                ...(split
                  ? []
                  : [{ id: 'search', label: t('chat.info.search'), icon: RiSearchLine }]),
                { id: 'info', label: t('chat.info.open'), icon: RiInformationLine },
                {
                  id: 'leave',
                  label: isGroup ? t('chat.leave.group') : t('chat.leave.conversation'),
                  icon: RiDeleteBinLine,
                  variant: 'destructive',
                  separated: true,
                },
              ]}
              onSelect={(action) => {
                if (action === 'info') openInfo();
                else if (action === 'search') toggleSearch();
                else void confirmLeave();
              }}
            >
              <ComposerIconButton icon={RiMore2Line} accessibilityLabel={t('chat.actions')} />
            </MessageContextMenu>
          ),
        }).dividers(),
      ).safeAreaPadding('top'),
      pins.length > 0 && !pinsHidden
        ? LPinnedMessageBar(pins, {
            index: pinIndex,
            onPressPin: (_pin, index) => setPinIndex(index + 1 >= pins.length ? 0 : index + 1),
            onDismiss: () => setPinsHidden(true),
            dismissLabel: t('common.close'),
            formatTitle: (index, total) =>
              total > 1 ? t('chat.pinned.numbered', { index: index + 1 }) : t('chat.pinned.one'),
          })
        : null,
      search !== null
        ? VStack(
            LChatSearchField([search, setSearch], {
              placeholder: t('chat.search.inConversation'),
              onClear: () => setSearch(null),
              autoFocus: true,
            }),
          )
            .padding('horizontal', 'md')
            .padding('vertical', 'sm')
        : null,
      Embed((render) => (
        <KeyboardAvoidingView behavior="padding" style={styles.root}>
          {render(
            LChatBackground(
              matches.length === 0 && search !== null
                ? emptyState({
                    art: 'search',
                    title: t('emptyStates.noMessagesMatch'),
                    description: t('emptyStates.searchMessages'),
                    variant: 'compact',
                  })
                : items.length === 0 && timeline.reachedStart
                  ? emptyState({
                      title: t('emptyStates.noMessages'),
                      description: t('chat.empty.conversation'),
                      footer: <BloomText variant="caption-1-regular">{t('chat.e2ee')}</BloomText>,
                    })
                  : Embed(
                      <Transcript
                        items={listItems}
                        isGroup={isGroup}
                        typing={timeline.typing}
                        unreadCount={view.unreadCount}
                        reachedStart={timeline.reachedStart}
                        onLoadOlder={onLoadOlder}
                        labels={bubbleLabels}
                      />,
                    ),
              { patternImage: WALLPAPER },
            )
              .style('pattern')
              .frame({ minHeight: 'none' })
              .grow(),
          )}
          {render(
            VStack(
              Embed(
                <Composer
                  initialDraft={startDraft}
                  onDraftChange={onDraftChange}
                  target={target}
                  onClearTarget={() => setTarget(null)}
                  notice={notice?.text}
                  noticeBusy={notice?.busy}
                  noticeError={notice?.error}
                  note={unreachable?.banner}
                  mentionables={mentionables}
                  onSendText={sendText}
                  onSendAttachments={sendAttachments}
                  onSendPoll={onSendPoll}
                  onSendPlace={onSendPlace}
                  onSendContact={onSendContact}
                  onSendSticker={onSendSticker}
                  onTyping={onTyping}
                />,
              ),
            ).safeAreaPadding('bottom'),
          )}
        </KeyboardAvoidingView>
      )),
      // One menu for the screen: Bloom draws a dropdown on the web and a sheet
      // on a phone, and a message opens it through its own long press.
      Embed((render) => (
        <MessageContextMenu
          open={menuFor !== null}
          onOpenChange={(open) => {
            if (!open) setMenuFor(null);
          }}
          label={t('message.actions')}
          items={menuItems}
          reactions={menuSource && menuSource.sendState !== 'failed' ? undefined : false}
          selectedReaction={
            menuSource?.reactions.find((reaction) => ctx.me && reaction.accountIds.includes(ctx.me))
              ?.key
          }
          onSelectReaction={(emoji) => {
            if (menuFor) actions.react(menuFor, emoji);
            setMenuFor(null);
          }}
          onSelect={(action) => {
            const id = menuFor;
            setMenuFor(null);
            if (!id) return;
            if (action === 'pin' || action === 'unpin') actions.pin(id, action === 'pin');
            else if (action === 'reply') actions.reply(id);
            else if (action === 'edit') actions.edit(id);
            else if (action === 'delete') actions.remove(id);
            else if (action === 'copy') {
              const source = sources.get(id);
              if (source?.content.kind === 'text') {
                void Clipboard.setStringAsync(source.content.body).then(() =>
                  toast.success(t('message.copied')),
                );
              }
            }
          }}
        >
          {render(MENU_ANCHOR)}
        </MessageContextMenu>
      )),
      Embed(<MediaViewer ref={viewer} />),
    )
      .frame({ minHeight: 'none' })
      .grow(),
  );
}

/** Where the message menu opens from: a point near the composer, for Bloom's dropdown to hang off. */
const MENU_ANCHOR = VStack()
  .position({ left: '2xl', bottom: '96' })
  .frame({ width: 'none', height: 'none' });

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
});
import { emptyState } from '@/components/shell/AlloEmptyState';
import { Text as BloomText } from '@oxy.so/bloom/typography';
