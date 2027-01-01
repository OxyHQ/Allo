import { useState, useEffect } from 'react';
import { View, FlatList, Platform } from 'react-native';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { OxySignInButton } from '@oxy.so/services/ui/client';
import { Button } from '@oxy.so/bloom/button';
import { BloomImage } from '@oxy.so/bloom/image';
import { ChatComposer } from '@oxy.so/bloom/chat-composer';
import { Text } from '@oxy.so/bloom/typography';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { MessageBubble } from '@oxy.so/bloom/message-bubble';
import { List } from '@oxy.so/bloom/list';
import { RiSettings4Line } from '@oxy.so/bloom/icons/RiSettings4Line';
import { confirm } from '@oxy.so/bloom/surfaces';
import { setStringAsync } from 'expo-clipboard';
import type { Channel, ChannelPost } from '@allo/shared-types';
import type { DocumentPickerAsset } from 'expo-document-picker';
import { useTask, useRead } from '@/lib/requests';
import { channelTarget, privatePost, useReader, type ChannelPage } from '@/lib/channels';
import { pickPublic, uploadPublic } from '@/lib/files/public';
import { validId } from '@/lib/links';
import { useChats } from './Session';
import { Notice, Page, Failure } from './State';
import { ChannelVideo } from './Media';
import { publicVideo } from '@/lib/files/media';
import { ChannelForm } from './ChannelForm';

interface Props {
  channel: Channel;
  postId?: string;
  refresh: () => void;
}
export function ChannelView({ channel, postId, refresh }: Props) {
  const { t, i18n } = useTranslation();
  const reader = useReader();
  const { chat, state } = useChats();
  const [editing, settings] = useState(false);
  const [cursor, page] = useState('');
  const [previous, remember] = useState<ChannelPost[]>([]);
  const [text, write] = useState('');
  const [files, picked] = useState<DocumentPickerAsset[]>([]);
  const [changing, change] = useState<string>();
  const [reacting, choose] = useState<string>();
  const { busy, error, run } = useTask();
  const target = channelTarget(channel);
  const path = (reader.account ? target : '/' + encodeURIComponent(channel.handle)) + '/posts';
  const viewer = channel.viewer;
  const isPrivate = channel.kind === 'private';
  const id = channel.conversationId;
  const allowed =
    !isPrivate ||
    Boolean(
      Platform.OS !== 'web' &&
        id &&
        chat &&
        state.phase === 'ready' &&
        (viewer?.following || viewer?.admin),
    );
  const feed = useRead(
    allowed ? JSON.stringify([path, cursor, postId]) : null,
    async (): Promise<ChannelPage<ChannelPost>> => {
      if (isPrivate && id && chat) {
        if (viewer?.admin && !chat.getSnapshot().conversations.some((c) => c.id === id))
          await reader.write(target + '/seat', 'POST');
        await chat.privateChannel(id);
        await chat.markRead(id);
        return { items: [] };
      }
      if (postId) {
        if (!validId(postId)) throw new Error('missing_post');
        const item = await reader.read<{ post: ChannelPost }>(
          path + '/' + encodeURIComponent(postId),
        );
        return { items: [item.post] };
      }
      return reader.read<ChannelPage<ChannelPost>>(
        path + '?limit=30' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      );
    },
  );
  useEffect(() => {
    if (viewer?.following && viewer.unread && reader.account && !isPrivate && feed.value) {
      void reader
        .write(target + '/read', 'PUT')
        .catch(() => console.warn('Unable to mark channel as read'));
    }
  }, [feed.value, viewer?.following, viewer?.unread, reader.account, isPrivate, target]);
  const posts =
    allowed && isPrivate && chat && id
      ? state.messages
          .filter((m) => m.conversationId === id && (!postId || m.id === postId))
          .reverse()
          .map((m) => privatePost(m, state.reactions, chat.accountId, channel.id))
      : [...previous, ...(feed.value?.items ?? [])];
  const action = (work: () => Promise<void>) => () => void run(work, 'allo.channels.failed');
  const follow = action(async () => {
    await reader.write(
      target + '/follow',
      viewer?.following || viewer?.requested ? 'DELETE' : 'POST',
    );
    refresh();
  });
  const mute = action(async () => {
    await reader.write(target + '/mute', 'PUT', { muted: !viewer?.muted });
    refresh();
  });
  const reload = () => {
    remember([]);
    page('');
    feed.refresh();
  };
  const react = (post: ChannelPost, emoji: string) =>
    action(async () => {
      choose(undefined);
      if (isPrivate) {
        const message = state.messages.find((m) => m.id === post.id && m.conversationId === id);
        if (!message || !chat) throw new Error('missing_message');
        await chat.react(message, emoji);
      } else {
        const remove = post.myReaction === emoji;
        await reader.write(
          path + '/' + post.id + '/reaction',
          remove ? 'DELETE' : 'PUT',
          remove ? undefined : { emoji },
        );
        reload();
      }
    })();
  const publish = action(async () => {
    if (!viewer?.admin || !reader.account || !allowed) return;
    if (isPrivate) {
      if (!chat || !id || !text.trim()) return;
      await chat.reply(text, id);
    } else if (changing) {
      await reader.write(path + '/' + changing, 'PATCH', { text });
      change(undefined);
    } else {
      const media = [];
      for (const file of files) media.push(await uploadPublic(reader.account, file));
      await reader.write(path, 'POST', { text, media });
    }
    picked([]);
    write('');
    if (!isPrivate) reload();
  });
  const attach = action(async () => {
    const assets = await pickPublic();
    if (files.length + assets.length > 10) throw new Error('too_many_attachments');
    picked([...files, ...assets]);
  });
  if (editing && viewer?.admin)
    return <ChannelForm channel={channel} close={() => settings(false)} refresh={refresh} />;
  const followLabel = viewer?.following
    ? 'unfollow'
    : viewer?.requested
      ? 'requested'
      : isPrivate
        ? 'request'
        : 'follow';
  return (
    <Page
      title={channel.name}
      onBack={() => router.replace('/channels')}
      actions={
        viewer?.admin ? (
          <Button
            icon={RiSettings4Line}
            accessibilityLabel={t('allo.channels.settings.title')}
            appearance="plain"
            onPress={() => settings(true)}
          />
        ) : undefined
      }
    >
      <View className="gap-1 px-4 py-2">
        <Text variant="body-medium">
          @{channel.handle} · {t('allo.channels.followers', { count: channel.followerCount })}
        </Text>
        {channel.description ? (
          <Text variant="body-regular" numberOfLines={3}>
            {channel.description}
          </Text>
        ) : null}
        <View className="flex-row flex-wrap items-center gap-2 py-1">
          {reader.account ? (
            !viewer?.admin ? (
              <Button
                appearance={viewer?.following ? 'subtle' : 'solid'}
                onPress={follow}
                disabled={busy}
              >
                {t('allo.channels.' + followLabel)}
              </Button>
            ) : null
          ) : (
            <OxySignInButton />
          )}
          {viewer?.following ? (
            <Button appearance="plain" onPress={mute}>
              {t(viewer.muted ? 'allo.channels.notificationsOn' : 'allo.channels.notificationsOff')}
            </Button>
          ) : null}
          {channel.url ? (
            <Button
              appearance="plain"
              onPress={action(async () => {
                await setStringAsync(channel.url ?? '');
              })}
            >
              {t('allo.channels.share')}
            </Button>
          ) : null}
        </View>
      </View>
      <Notice message={error} />
      {!allowed ? (
        <EmptyState
          title={t('allo.channels.privateTitle')}
          description={t(
            viewer?.requested ? 'allo.channels.requestedDesc' : 'allo.channels.privateDesc',
          )}
        />
      ) : feed.failed ? (
        <Failure message="allo.channels.feedFailed" retry={feed.refresh} />
      ) : feed.pending && !previous.length ? (
        <List loading />
      ) : (
        <FlatList
          data={posts}
          keyExtractor={(row) => row.id}
          contentContainerStyle={{ gap: 12, padding: 16 }}
          onRefresh={reload}
          refreshing={feed.pending}
          ListEmptyComponent={<EmptyState title={t('allo.channels.noPosts')} />}
          ListFooterComponent={
            feed.value?.nextCursor ? (
              <Button
                appearance="plain"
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
            <View className="gap-1">
              <MessageBubble
                direction="incoming"
                text={item.text}
                editedLabel={item.editedAt ? t('allo.channels.edited') : undefined}
                time={new Date(item.publishedAt).toLocaleString(i18n.language)}
                reactions={item.reactions.map((reaction) => ({
                  ...reaction,
                  mine: item.myReaction === reaction.emoji,
                }))}
                onToggleReaction={reader.account ? (emoji) => react(item, emoji) : undefined}
                onAddReaction={
                  reader.account
                    ? () => choose(reacting === item.id ? undefined : item.id)
                    : undefined
                }
                media={
                  item.media.length ? (
                    <View className="gap-2">
                      {item.media.map((medium) =>
                        medium.kind === 'image' ? (
                          <BloomImage
                            key={medium.url}
                            source={medium.url}
                            alt={medium.alt ?? ''}
                            style={{ width: 230, height: 180 }}
                          />
                        ) : medium.kind === 'video' && publicVideo(medium.url) ? (
                          <ChannelVideo
                            key={medium.url}
                            uri={medium.url}
                            label={t('allo.attachment.play')}
                          />
                        ) : (
                          <Button key={medium.url} href={medium.url} appearance="plain">
                            {t(
                              medium.kind === 'video'
                                ? 'allo.channels.video'
                                : 'allo.channels.file',
                            )}
                          </Button>
                        ),
                      )}
                    </View>
                  ) : undefined
                }
              />
              {reacting === item.id ? (
                <View className="flex-row gap-1">
                  {['❤️', '👍', '😂', '😮', '🙏'].map((emoji) => (
                    <Button key={emoji} appearance="plain" onPress={() => react(item, emoji)}>
                      {emoji}
                    </Button>
                  ))}
                </View>
              ) : null}
              {viewer?.admin && !isPrivate ? (
                <View className="flex-row gap-2">
                  <Button
                    appearance="plain"
                    onPress={() => {
                      change(item.id);
                      write(item.text);
                    }}
                  >
                    {t('actions.edit')}
                  </Button>
                  <Button
                    appearance="plain"
                    onPress={action(async () => {
                      if (await confirm({ title: t('actions.removePost'), destructive: true })) {
                        await reader.write(path + '/' + item.id, 'DELETE');
                        reload();
                      }
                    })}
                  >
                    {t('actions.delete')}
                  </Button>
                </View>
              ) : null}
            </View>
          )}
        />
      )}
      {viewer?.admin && allowed ? (
        <ChatComposer
          value={text}
          onValueChange={write}
          disabled={busy}
          canSend={Boolean(text.trim() || files.length)}
          onSend={publish}
          placeholder={t(
            changing ? 'allo.channels.editPlaceholder' : 'allo.channels.composePlaceholder',
          )}
          onAttachPress={!isPrivate && !changing ? attach : undefined}
          attachments={files.map((file, index) => ({ id: String(index), name: file.name }))}
          onRemoveAttachment={(id) => picked(files.filter((_, index) => String(index) !== id))}
          banner={
            changing ? (
              <Button
                appearance="plain"
                onPress={() => {
                  change(undefined);
                  write('');
                }}
              >
                {t('actions.cancel')}
              </Button>
            ) : undefined
          }
        />
      ) : null}
    </Page>
  );
}
