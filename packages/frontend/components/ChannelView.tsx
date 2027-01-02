import {
  memo,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { FlatList, type FlatListProps, KeyboardAvoidingView, Platform, View } from 'react-native';
import { useIsFocused } from 'expo-router';
import { useBackWithFallback } from '@oxy.so/bloom/panel-routing/expo-router';
import { useTranslation } from 'react-i18next';
import { OxySignInButton } from '@oxy.so/services/ui/client';
import { Button } from '@oxy.so/bloom/button';
import {
  ChatComposer,
  ComposerBanner,
  MessageContextMenu,
  type MessageMenuItem,
} from '@oxy.so/bloom/chat-composer';
import { ChatBackground, ChatHeader, ScrollToBottomButton } from '@oxy.so/bloom/chat-screen';
import { Text } from '@oxy.so/bloom/typography';
import { Dialog } from '@oxy.so/bloom/dialog';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { useShare } from '@oxy.so/bloom/hooks';
import { MessageBubble, BALLOON_GUTTER, DateSeparator } from '@oxy.so/bloom/message-bubble';
import { ImageMessage } from '@oxy.so/bloom/message-media';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { List } from '@oxy.so/bloom/list';
import { RiDeleteBinLine } from '@oxy.so/bloom/icons/RiDeleteBinLine';
import { RiEditLine } from '@oxy.so/bloom/icons/RiEditLine';
import { RiFileCopyLine } from '@oxy.so/bloom/icons/RiFileCopyLine';
import { RiShareForwardLine } from '@oxy.so/bloom/icons/RiShareForwardLine';
import { RiSettings4Line } from '@oxy.so/bloom/icons/RiSettings4Line';
import { RiNotificationLine } from '@oxy.so/bloom/icons/RiNotificationLine';
import { RiNotificationOffLine } from '@oxy.so/bloom/icons/RiNotificationOffLine';
import { confirm } from '@oxy.so/bloom/surfaces';
import {
  ZoomableMediaGallery,
  type ZoomableMediaGalleryHandle,
} from '@oxy.so/bloom/zoomable-media-gallery';
import { setStringAsync } from 'expo-clipboard';
import {
  MAX_CHANNEL_POST_MEDIA,
  MAX_CHANNEL_POST_TEXT_LENGTH,
  type Channel,
  type ChannelPost,
} from '@allo/shared-types';
import type { DocumentPickerAsset } from 'expo-document-picker';
import { useTask, useRead } from '@/lib/requests';
import {
  channelTarget,
  markPublicChannelRead,
  privatePost,
  useReader,
  type ChannelPage,
} from '@/lib/channels';
import {
  channelAddress,
  channelMedia,
  channelReaction,
  channelPostLookup,
  channelTurns,
  type ChannelTurn,
} from '@/lib/channelPosts';
import { matchesChannelRoom } from '@/lib/chat/channelRows';
import { quickReactions, rememberEmoji } from '@/lib/chat/emoji';
import { threadClock, TurnArrivals, incomingSince } from '@/lib/chat/timeline';
import { pickPublic, uploadPublic } from '@/lib/files/public';
import { validId } from '@/lib/links';
import { useChats } from './Session';
import { useMailbox } from './Mailbox';
import { messageLinksRenderer } from './MessageLinks';
import { EmojiPanel } from './ChatTools';
import { useChatBack } from './useChatBack';
import { useTurnFocus } from './useTurnFocus';
import { Notice, Failure } from './State';
import { ChannelVideo } from './Media';
import { publicVideo } from '@/lib/files/media';
import { ChannelForm } from './ChannelForm';

interface Props {
  channel: Channel;
  postId?: string;
  refresh: () => void;
}

const visibility = { viewAreaCoveragePercentThreshold: 10, minimumViewTime: 300 };
const placement = { base: 'bottom', md: 'center' } as const;
const postKey = (turn: ChannelTurn) => turn.post.id;

export function ChannelView({ channel, postId, refresh }: Props) {
  const { t, i18n } = useTranslation();
  const reader = useReader();
  const back = useBackWithFallback('/channels');
  const { chat, state } = useChats();
  const { recent } = useMailbox();
  const [editing, settings] = useState(false);
  const [info, showInfo] = useState(false);
  const [cursor, page] = useState('');
  const [previous, remember] = useState<ChannelPost[]>([]);
  const [changes, revise] = useState(new Map<string, ChannelPost | null>());
  const [text, write] = useState('');
  const [files, picked] = useState<DocumentPickerAsset[]>([]);
  const [changing, change] = useState<{ id: string; text: string; original: string }>();
  const [menu, menuFor] = useState<string>();
  const [picker, choose] = useState<string>();
  const [width, measure] = useState(320);
  const [away, setAway] = useState<string>();
  const [arrivals] = useState(() => new TurnArrivals([]));
  const [seen, viewed] = useState<string>();
  const [viewing, galleryOpen] = useState(false);
  const gallery = useRef<ZoomableMediaGalleryHandle>(null);
  const { busy, error, run } = useTask();
  const { shareUrl, copied, reset } = useShare();
  const focused = useIsFocused();
  const foreground = useScreenVisible();
  const active = focused && foreground;
  const target = channelTarget(channel);
  const path = `${reader.account ? target : `/${encodeURIComponent(channel.handle)}`}/posts`;
  const viewer = channel.viewer;
  const live = channel.state === 'live';
  const admin = Boolean(live && reader.account && viewer?.admin);
  const isPrivate = channel.kind === 'private';
  const id = channel.conversationId;
  const member =
    Platform.OS !== 'web' &&
    id &&
    chat &&
    chat.accountId === reader.account &&
    (viewer?.following || viewer?.admin);
  const starting = isPrivate && member && state.phase === 'starting';
  // The first visit can establish a seat. Existing rooms must match the channel
  // before we open them, and no local messages are shown until the join finishes.
  const room = isPrivate && member ? state.conversations.find((row) => row.id === id) : undefined;
  const canOpen =
    live &&
    (!isPrivate ||
      Boolean(member && state.phase === 'ready' && (!room || matchesChannelRoom(channel, room))));
  const allowed = canOpen && (!isPrivate || !!room);
  const currentRoom = () => chat?.getSnapshot().conversations.find((row) => row.id === id);
  const invalidTarget = postId !== undefined && !validId(postId);
  const feed = useRead(
    canOpen && !invalidTarget && (!isPrivate || active) ? JSON.stringify([path, cursor, id]) : null,
    async (): Promise<ChannelPage<ChannelPost>> => {
      if (isPrivate) {
        if (!id || !chat) throw new Error('missing_conversation');
        const held = currentRoom();
        if (held && !matchesChannelRoom(channel, held)) throw new Error('unavailable_channel');
        if (viewer?.admin && !held) await reader.write(`${target}/seat`, 'POST');
        await chat.privateChannel(id);
        if (!matchesChannelRoom(channel, currentRoom())) throw new Error('unavailable_channel');
        return { items: [] };
      }
      return reader.read<ChannelPage<ChannelPost>>(
        `${path}?limit=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
    },
  );

  const posts = useMemo(() => {
    if (isPrivate) {
      if (!allowed || !chat || !id) return [];
      return state.messages
        .filter((m) => m.conversationId === id)
        .map((m) => privatePost(m, state.reactions, chat.accountId, channel.id));
    }
    return [...previous, ...(feed.value?.items ?? [])];
  }, [
    isPrivate,
    allowed,
    chat,
    id,
    state.messages,
    state.reactions,
    channel.id,
    previous,
    feed.value,
  ]);

  // A notification can target a post outside page one. Load that single post
  // only if the feed doesn't cover it. A private event never goes to this API.
  const linked = validId(postId) ? postId : undefined;
  const lookup = channelPostLookup(channel, linked, posts, changes);
  const address = (feed.value || cursor) && lookup ? `${path}/${encodeURIComponent(lookup)}` : null;
  const direct = useRead(address, async () => {
    if (!address) throw new Error('missing_post');
    const { post } = await reader.read<{ post: ChannelPost }>(address);
    if (post.id !== linked || post.channelId !== channel.id || post.state !== 'live')
      throw new Error('missing_post');
    return post;
  });
  const clock = useMemo(
    () => threadClock(i18n.language, t('allo.thread.today'), t('allo.thread.yesterday')),
    [i18n.language, t],
  );
  const turns = useMemo(
    () => channelTurns(channel.id, posts, direct.value, changes, clock),
    [channel.id, posts, direct.value, changes, clock],
  );
  const { timeline, onScrollToIndexFailed, onContentSizeChange } = useTurnFocus(
    turns,
    linked,
    postKey,
  );
  const reacting = picker ? turns.find((turn) => turn.post.id === picker)?.post : undefined;
  const newest = turns[0]?.post.id;
  const newCount = incomingSince(turns, away, admin ? channel.id : '');
  const viewability = useRef<FlatListProps<ChannelTurn>['onViewableItemsChanged']>(
    ({ viewableItems }) => {
      viewed(viewableItems.find((token) => token.index === 0)?.item.post.id);
    },
  ).current;

  // Prefetch, a hidden tab, or a link deep in history must not clear unread
  // messages. The public read cursor applies to the whole channel.
  const lastRead = useRef<string>(undefined);
  const atHead =
    active &&
    allowed &&
    !editing &&
    !info &&
    !viewing &&
    !menu &&
    !picker &&
    !direct.failed &&
    !direct.pending &&
    !!feed.value &&
    !!reader.account &&
    newest !== undefined &&
    newest === seen;
  const markRead = useEffectEvent(async () => {
    if (isPrivate) {
      const current = currentRoom();
      if (chat && matchesChannelRoom(channel, current)) await chat.markRead(current.id);
    } else await markPublicChannelRead(reader, channel);
  });
  useEffect(() => {
    if (!atHead || lastRead.current === newest) return;
    lastRead.current = newest;
    void markRead().catch(() => {
      if (lastRead.current === newest) lastRead.current = undefined;
      console.warn('Unable to mark channel as read');
    });
  }, [atHead, newest]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(reset, 2400);
    return () => clearTimeout(timer);
  }, [copied, reset]);
  const cancelEdit = changing && !busy ? () => change(undefined) : undefined;
  useChatBack(editing ? () => settings(false) : menu ? () => menuFor(undefined) : cancelEdit);

  const action = (work: () => Promise<void>) => () => void run(work, 'allo.channels.failed');
  const follow = action(async () => {
    await reader.write(
      `${target}/follow`,
      viewer?.following || viewer?.requested ? 'DELETE' : 'POST',
    );
    refresh();
  });
  const mute = action(async () => {
    await reader.write(`${target}/mute`, 'PUT', { muted: !viewer?.muted });
    refresh();
  });
  const reload = () => {
    remember([]);
    revise(new Map());
    page('');
    feed.refresh();
  };
  const update = (post: ChannelPost | null, key: string) => {
    if (post && (post.id !== key || post.channelId !== channel.id)) throw new Error('wrong_post');
    revise((earlier) => new Map(earlier).set(key, post));
  };
  const share = (post?: ChannelPost) =>
    action(async () => {
      const url = channelAddress(channel, post);
      if (!url) return;
      showInfo(false);
      if ((await shareUrl({ url, title: channel.name })) === 'failed')
        throw new Error('share_failed');
    })();
  const react = (post: ChannelPost, emoji: string) => {
    menuFor(undefined);
    choose(undefined);
    if (!reader.account) return showInfo(true);
    if (!allowed || !active || busy) return;
    void run(async () => {
      if (isPrivate) {
        if (!chat || !matchesChannelRoom(channel, currentRoom()))
          throw new Error('unavailable_channel');
        const message = chat
          .getSnapshot()
          .messages.find((m) => m.id === post.id && m.conversationId === id);
        if (!message) throw new Error('missing_message');
        await chat.react(message, emoji);
      } else {
        const { method, body } = channelReaction(post, emoji);
        const result = await reader.write<{ post: ChannelPost }>(
          `${path}/${encodeURIComponent(post.id)}/reaction`,
          method,
          body,
        );
        update(result.post, post.id);
      }
      rememberEmoji(recent, emoji);
    }, 'allo.inbox.reactionFailed');
  };
  const perform = (post: ChannelPost, key: string) => {
    if (key === 'close') return menuFor((current) => (current === post.id ? undefined : current));
    if (!allowed || !active || busy) return;
    if (key === 'menu') return menuFor(post.id);
    menuFor(undefined);
    if (key === 'more') return reader.account ? choose(post.id) : showInfo(true);
    if (key === 'copy')
      return action(async () => {
        if (!(await setStringAsync(post.text))) throw new Error('copy_failed');
      })();
    if (key === 'share') return share(post);
    if (!admin || isPrivate) return;
    if (key === 'edit') change({ id: post.id, text: post.text, original: post.text });
    if (key === 'delete')
      return action(async () => {
        if (
          !(await confirm({
            title: t('actions.removePost'),
            destructive: true,
            confirmLabel: t('actions.delete'),
          }))
        )
          return;
        await reader.write(`${path}/${encodeURIComponent(post.id)}`, 'DELETE');
        update(null, post.id);
        if (changing?.id === post.id) change(undefined);
      })();
  };
  const value = changing?.text ?? text;
  const attachments = changing ? [] : files;
  const canSend =
    Boolean(value.trim() || attachments.length) && value.length <= MAX_CHANNEL_POST_TEXT_LENGTH;
  const publish = action(async () => {
    if (!admin || !reader.account || !allowed || !active || !canSend) return;
    if (isPrivate) {
      const current = currentRoom();
      if (!chat || !matchesChannelRoom(channel, current)) throw new Error('unavailable_channel');
      await chat.reply(text, current.id);
    } else if (changing) {
      const result = await reader.write<{ post: ChannelPost }>(
        `${path}/${encodeURIComponent(changing.id)}`,
        'PATCH',
        { text: changing.text },
      );
      update(result.post, changing.id);
      change(undefined);
      return;
    } else {
      const media = [];
      for (const file of files) media.push(await uploadPublic(reader.account, file));
      const { post } = await reader.write<{ post: ChannelPost }>(path, 'POST', { text, media });
      update(post, post.id);
    }
    picked([]);
    write('');
    timeline.current?.scrollToOffset({ offset: 0, animated: true });
  });
  const attach = action(async () => {
    const assets = await pickPublic();
    if (files.length + assets.length > MAX_CHANNEL_POST_MEDIA)
      throw new Error('too_many_attachments');
    picked([...files, ...assets]);
  });
  if (editing && admin)
    return <ChannelForm channel={channel} close={() => settings(false)} refresh={refresh} />;
  const followLabel = viewer?.following
    ? 'unfollow'
    : viewer?.requested
      ? 'requested'
      : isPrivate
        ? 'request'
        : 'follow';
  const settingsButton = admin ? (
    <Button
      icon={RiSettings4Line}
      accessibilityLabel={t('allo.channels.settings.title')}
      appearance="plain"
      onPress={() => settings(true)}
    />
  ) : undefined;
  const followButton = reader.account ? (
    !admin && live ? (
      <Button appearance={viewer?.following ? 'subtle' : 'solid'} onPress={follow} disabled={busy}>
        {t(`allo.channels.${followLabel}`)}
      </Button>
    ) : null
  ) : (
    <OxySignInButton />
  );
  const maxWidth = Math.max(96, Math.min(288, width - 32 - BALLOON_GUTTER));
  const status = t('allo.channels.followers', { count: channel.followerCount });
  return (
    <KeyboardAvoidingView
      className="mx-auto w-full max-w-[780px] flex-1"
      behavior={Platform.OS === 'web' ? undefined : 'padding'}
    >
      <ChatHeader
        title={channel.name}
        avatarSource={channel.avatarUrl}
        status={status}
        showBack
        onPressBack={back}
        openInfoLabel={t('allo.channels.info')}
        onPressHeader={() => showInfo(true)}
        actions={settingsButton}
      />
      <Notice message={error || (copied ? 'allo.channels.linkCopied' : '')} />
      <ChatBackground variant="plain" edgeFade="both" style={{ flex: 1, minHeight: 0 }}>
        {!live ? (
          <EmptyState title={t('allo.channels.deleted')} />
        ) : starting || (isPrivate && feed.pending) ? (
          <List loading />
        ) : feed.failed && !previous.length ? (
          <Failure message="allo.channels.feedFailed" retry={feed.refresh} />
        ) : !allowed ? (
          <EmptyState
            title={t('allo.channels.privateTitle')}
            description={t(
              viewer?.requested ? 'allo.channels.requestedDesc' : 'allo.channels.privateDesc',
            )}
          />
        ) : invalidTarget ? (
          <EmptyState title={t('allo.channels.feedFailed')} />
        ) : (feed.pending && !previous.length) || direct.pending ? (
          <List loading />
        ) : (
          <FlatList
            ref={timeline}
            inverted
            data={turns}
            keyExtractor={postKey}
            onLayout={(event) => measure(event.nativeEvent.layout.width)}
            onScroll={({ nativeEvent }) => {
              const scrolled = nativeEvent.contentOffset.y > 220;
              setAway((anchor) => (scrolled ? (anchor ?? newest) : undefined));
            }}
            scrollEventThrottle={80}
            onViewableItemsChanged={viewability}
            viewabilityConfig={visibility}
            onScrollToIndexFailed={onScrollToIndexFailed}
            onContentSizeChange={onContentSizeChange}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 20 }}
            // RN Web forwards the inverted transform to both RefreshControl
            // and ScrollView. Its placeholder does not support pull to refresh.
            onRefresh={Platform.OS === 'web' || busy ? undefined : reload}
            refreshing={feed.pending}
            ListEmptyComponent={<EmptyState title={t('allo.channels.noPosts')} />}
            ListFooterComponent={
              feed.failed ? (
                <Failure message="allo.channels.feedFailed" retry={feed.refresh} />
              ) : feed.value?.nextCursor ? (
                <Button
                  appearance="plain"
                  disabled={busy}
                  onPress={() => {
                    remember(posts);
                    page(feed.value?.nextCursor ?? '');
                  }}
                >
                  {t('allo.channels.earlier')}
                </Button>
              ) : undefined
            }
            renderItem={({ item }) => (
              <ChannelPostRow
                item={item}
                channel={channel}
                admin={admin}
                time={Number.isFinite(item.message.at) ? clock.time(item.message.at) : undefined}
                arrivals={arrivals}
                highlighted={linked === item.post.id}
                maxWidth={maxWidth}
                menu={menu === item.post.id}
                gallery={gallery}
                perform={perform}
                react={react}
              />
            )}
          />
        )}
        {away && allowed && turns.length > 0 ? (
          <ScrollToBottomButton
            onPress={() => timeline.current?.scrollToOffset({ offset: 0, animated: true })}
            unreadCount={newCount}
            accessibilityLabel={t(newCount ? 'allo.thread.newMessages' : 'allo.thread.latest')}
            style={{ position: 'absolute', right: 16, bottom: 14 }}
          />
        ) : null}
      </ChatBackground>
      {direct.failed ? <Failure message="allo.channels.feedFailed" retry={direct.refresh} /> : null}
      {admin && allowed && !invalidTarget ? (
        <ChatComposer
          value={value}
          onValueChange={(next) => (changing ? change({ ...changing, text: next }) : write(next))}
          disabled={busy}
          canSend={canSend}
          onSend={publish}
          onEscape={cancelEdit}
          placeholder={t(
            changing ? 'allo.channels.editPlaceholder' : 'allo.channels.composePlaceholder',
          )}
          onAttachPress={!isPrivate && !changing ? attach : undefined}
          attachments={attachments.map((file, index) => ({ id: String(index), name: file.name }))}
          onRemoveAttachment={(id) => picked(files.filter((_, index) => String(index) !== id))}
          banner={
            changing ? (
              <ComposerBanner
                kind="edit"
                title={t('allo.channels.editing')}
                preview={changing.original}
                onClose={cancelEdit}
                closeLabel={t('actions.cancel')}
              />
            ) : undefined
          }
        />
      ) : live ? (
        <View className="flex-row items-center justify-center gap-2 p-2">
          {viewer?.following ? (
            <>
              <Button appearance="plain" onPress={() => showInfo(true)}>
                {t('allo.channels.following')}
              </Button>
              <Button
                appearance="plain"
                onPress={mute}
                disabled={busy}
                icon={viewer.muted ? RiNotificationOffLine : RiNotificationLine}
                accessibilityLabel={t(
                  viewer.muted ? 'allo.channels.notificationsOn' : 'allo.channels.notificationsOff',
                )}
              />
            </>
          ) : !info ? (
            followButton
          ) : null}
        </View>
      ) : null}
      {info ? (
        <Dialog
          open
          header={{ title: t('allo.channels.info'), showClose: true }}
          placement={placement}
          onClose={() => showInfo(false)}
          maxWidth={440}
        >
          <View className="gap-3 px-4 py-2">
            <Text variant="body-medium">
              @{channel.handle} · {status}
            </Text>
            {channel.description ? <Text variant="body-regular">{channel.description}</Text> : null}
            {channelAddress(channel) ? (
              <Button appearance="plain" icon={RiShareForwardLine} onPress={() => share()}>
                {t('allo.channels.share')}
              </Button>
            ) : null}
            {followButton}
          </View>
        </Dialog>
      ) : null}
      {reacting && active ? (
        <EmojiPanel
          reaction
          recent={recent}
          select={(glyph) => react(reacting, glyph)}
          close={() => choose(undefined)}
        />
      ) : null}
      <ZoomableMediaGallery ref={gallery} appearance="adaptive" onOpenChange={galleryOpen} />
    </KeyboardAvoidingView>
  );
}

const ChannelPostRow = memo(function ChannelPostRow({
  item,
  channel,
  admin,
  time,
  arrivals,
  highlighted,
  maxWidth,
  menu,
  gallery,
  perform,
  react,
}: {
  item: ChannelTurn;
  channel: Channel;
  admin: boolean;
  time?: string;
  arrivals: TurnArrivals;
  highlighted: boolean;
  maxWidth: number;
  menu: boolean;
  gallery: RefObject<ZoomableMediaGalleryHandle | null>;
  perform: (post: ChannelPost, action: string) => void;
  react: (post: ChannelPost, emoji: string) => void;
}) {
  const { t } = useTranslation();
  const { post, position, stamp, reactions } = item;
  const first = position === 'first' || position === 'single';
  const open = () => perform(post, 'menu');
  const [entering] = useState(() => arrivals.isNew(item.message));
  useLayoutEffect(() => {
    if (entering) arrivals.commit(item.message);
  }, [arrivals, entering, item.message]);
  const pick = (emoji: string) => react(post, emoji);
  const buttons: MessageMenuItem[] = [];
  if (post.text) buttons.push({ id: 'copy', label: t('chatUI.copy'), icon: RiFileCopyLine });
  if (channelAddress(channel, post))
    buttons.push({
      id: 'share',
      label: t('allo.channels.sharePost'),
      icon: RiShareForwardLine,
    });
  if (admin && channel.kind === 'standard') {
    buttons.push(
      { id: 'edit', label: t('actions.edit'), icon: RiEditLine, separated: true },
      {
        id: 'delete',
        label: t('actions.delete'),
        icon: RiDeleteBinLine,
        variant: 'destructive',
      },
    );
  }
  const { photos, entries } = channelMedia(channel, post);
  const direction = admin ? 'outgoing' : 'incoming';
  return (
    <View style={{ paddingTop: first ? 8 : 2, paddingBottom: 2 }}>
      {stamp ? <DateSeparator label={stamp} style={{ marginVertical: 12 }} /> : null}
      <MessageContextMenu
        trigger="manual"
        align={admin ? 'end' : 'start'}
        open={menu}
        onOpenChange={(next) => perform(post, next ? 'menu' : 'close')}
        label={t('allo.inbox.messageActions')}
        items={buttons}
        onSelect={(key) => perform(post, key)}
        reactions={quickReactions}
        selectedReaction={post.myReaction ?? undefined}
        onSelectReaction={pick}
        onMoreReactions={() => perform(post, 'more')}
      >
        <MessageBubble
          testID={`allo-channel-post-${post.id}`}
          direction={direction}
          shape="balloon"
          position={position}
          rowInsets={false}
          maxWidth="100%"
          text={post.text}
          renderEntity={messageLinksRenderer(post.text)}
          highlighted={highlighted}
          entering={entering}
          editedLabel={post.editedAt ? t('allo.channels.edited') : undefined}
          time={time}
          reactions={reactions}
          onLongPress={open}
          onContextMenu={open}
          onDoublePress={() => pick('❤️')}
          onToggleReaction={pick}
          onAddReaction={reactions.length === 1 && reactions[0].count === 1 ? undefined : open}
          mediaFit={photos.length ? 'bleed' : 'inset'}
          media={
            entries.length ? (
              <View className="gap-2 items-center">
                {entries.map(({ medium, key, photoIndex }) =>
                  medium.kind === 'image' ? (
                    <ImageMessage
                      key={key}
                      source={medium.url}
                      accessibilityLabel={medium.alt || t('allo.inbox.openPhoto')}
                      maxWidth={maxWidth}
                      aspectRatio={photos[photoIndex].aspectRatio}
                      tone={direction}
                      onPress={() => gallery.current?.open(photos, photoIndex)}
                    />
                  ) : medium.kind === 'video' && publicVideo(medium.url) ? (
                    <ChannelVideo key={key} uri={medium.url} label={t('allo.attachment.play')} />
                  ) : (
                    <Button key={key} href={medium.url} appearance="plain">
                      {t(medium.kind === 'video' ? 'allo.channels.video' : 'allo.channels.file')}
                    </Button>
                  ),
                )}
              </View>
            ) : undefined
          }
        />
      </MessageContextMenu>
    </View>
  );
});
