import { useAlloHost } from '../lib/host';
import { useEffect, useMemo, useState } from 'react';
import { View, Pressable } from 'react-native';
import { useTranslation } from 'react-i18next';
import { List, type ListEntry, type ListAction } from '@oxy.so/bloom/list';
import { ChatSearchField, type ChatPreview } from '@oxy.so/bloom/chat-list';
import { PageHeader } from '@oxy.so/bloom/page-header';
import { Button } from '@oxy.so/bloom/button';
import { Text } from '@oxy.so/bloom/typography';
import { UnreadBadge } from '@oxy.so/bloom/chat-indicators';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@oxy.so/bloom/dropdown-menu';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { RiArchiveLine } from '@oxy.so/bloom/icons/RiArchiveLine';
import { RiCheckboxCircleLine } from '@oxy.so/bloom/icons/RiCheckboxCircleLine';
import { RiFolderOpenLine } from '@oxy.so/bloom/icons/RiFolderOpenLine';
import { RiPushpinLine } from '@oxy.so/bloom/icons/RiPushpinLine';
import { RiUnpinLine } from '@oxy.so/bloom/icons/RiUnpinLine';
import { RiInformationLine } from '@oxy.so/bloom/icons/RiInformationLine';
import { RiPhoneLine } from '@oxy.so/bloom/icons/RiPhoneLine';
import { RiFilter3Line } from '@oxy.so/bloom/icons/RiFilter3Line';
import { RiMailLine } from '@oxy.so/bloom/icons/RiMailLine';
import { RiMailOpenLine } from '@oxy.so/bloom/icons/RiMailOpenLine';
import { RiVolumeMuteLine } from '@oxy.so/bloom/icons/RiVolumeMuteLine';
import { RiVolumeUpLine } from '@oxy.so/bloom/icons/RiVolumeUpLine';
import { RiEditBoxLine } from '@oxy.so/bloom/icons/RiEditBoxLine';
import { RiCheckboxCircleFill } from '@oxy.so/bloom/icons/RiCheckboxCircleFill';
import { RiSubtractLine } from '@oxy.so/bloom/icons/RiSubtractLine';
import { useTheme } from '@oxy.so/bloom/theme';
import { RiCloseLine } from '@oxy.so/bloom/icons/RiCloseLine';
import type { usePeople } from '@/lib/people/usePeople';
import { useTask } from '@/lib/requests';
import type { Conversation, Message } from '@/lib/chat/record';
import { folded, inboxSections, inFolder, matchingRooms } from '@/lib/chat/mailbox';
import { turnPreview } from '@/lib/chat/timeline';
import { callLabel } from '@/lib/calls/log';
import { useChats } from './Session';
import { useMailbox } from './Mailbox';
import { ChatPortrait } from './ChatPortrait';
import { Notice } from './State';
import { inboxOrder, matchingChannels, type InboxChannel } from '@/lib/chat/channelRows';
import { useInboxChannels } from './useInboxChannels';
import { useChatBack } from './useChatBack';

type Props = {
  rows: Conversation[];
  people: ReturnType<typeof usePeople>;
  title: (row: Conversation) => string;
  selected?: string;
  active: boolean;
  listVisible: boolean;
  inspect?: (id: string) => void;
  open: (id: string) => void;
  archived: (rows: Conversation[]) => void;
};

function attachmentPreview(message: Message, caption: string): ChatPreview['attachment'] {
  const file = message.attachment;
  if (!file) return;
  const kind =
    file.kind === 'image'
      ? 'photo'
      : file.kind === 'video'
        ? 'video'
        : file.mime.startsWith('audio/')
          ? 'voice'
          : 'file';
  return { kind, label: caption || file.name };
}

export function Inbox({
  rows,
  people,
  title,
  selected,
  active,
  listVisible,
  inspect,
  open,
  archived,
}: Props) {
  const { t, i18n } = useTranslation();
  const { navigate, close } = useAlloHost();
  const { chat, state } = useChats();
  const { folders, folder, setFolder, update, failed, query, search } = useMailbox();
  const { run, error, busy } = useTask();
  const theme = useTheme();
  const [editing, editPins] = useState(false);
  const [chosen, choose] = useState<string[]>([]);
  const [undo, setUndo] = useState<{ ids: string[]; pinned: string[]; archive: boolean }>();
  const [tile, setTile] = useState(76);
  const term = folded(query);
  const last = useMemo(() => {
    const result = new Map<string, Message>();
    for (const message of state.messages) result.set(message.conversationId, message);
    return result;
  }, [state.messages]);

  const channels = useInboxChannels(listVisible, chat, state, last);
  const feeds = matchingChannels(channels.rows, folder, term);
  const count = rows.filter((c) => c.request).length;
  const unread =
    inFolder(rows, folders, 'unread').length + channels.rows.filter((entry) => entry.unread).length;
  const archiveCount = inFolder(rows, folders, 'archived').length;
  const inArchive = folder === 'archived';
  const visible = inFolder(rows, folders, folder);
  const found = matchingRooms(
    visible,
    state.messages,
    term,
    (id) => `${people.name(id)} @${people.person(id)?.handle ?? ''}`,
  );
  const matching = term
    ? visible.filter((row) => found.has(row.id) || folded(title(row)).includes(term))
    : visible;
  const sections = inboxSections(matching, folders, folder, term);
  const picked = matching.filter((row) => chosen.includes(row.id));
  useEffect(() => {
    if (picked.length < chosen.length) choose(picked.map((row) => row.id));
  }, [chosen.length, picked]);
  const selecting = picked.length > 0;
  const editingPins = editing && !selecting && folder === 'all' && !term;
  const toggle = (id: string) =>
    choose((previous) =>
      previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id],
    );
  const changeFolder = (key: string) => {
    editPins(false);
    choose([]);
    search('');
    setUndo(undefined);
    setFolder(key);
  };
  const clear = editingPins
    ? () => editPins(false)
    : selecting
      ? () => choose([])
      : query
        ? () => search('')
        : folder !== 'all'
          ? () => changeFolder('all')
          : undefined;
  useChatBack(active ? clear : undefined);

  const compose = () => navigate({ screen: 'compose' });
  const activate = (id: string) => {
    if (editingPins) update({ type: 'pin', id });
    else if (selecting) toggle(id);
    else open(id);
  };
  const mark = (targets: Conversation[], unread: boolean, readChannels: InboxChannel[] = []) => {
    if (!chat || busy) return;
    void run(async () => {
      for (const room of targets) {
        if (!room.request && Boolean(room.unread) !== unread) await chat.markRead(room.id, unread);
      }
      if (!unread && readChannels.length) await channels.read(readChannels);
      choose([]);
    }, 'actions.failed');
  };
  const archive = (targets: Conversation[]) => {
    const ids = targets.map((room) => room.id);
    if (!update(ids.map((id) => ({ type: 'archive', id })))) return;
    setUndo({ ids, pinned: folders.pinned.filter((id) => ids.includes(id)), archive: !inArchive });
    choose([]);
    archived(targets);
  };
  const restore = () => {
    if (!undo) return;
    const ids = undo.ids.filter(
      (id) => rows.some((row) => row.id === id) && folders.archived.includes(id) === undo.archive,
    );
    if (
      update([
        ...ids.map((id) => ({ type: 'archive' as const, id })),
        ...undo.pinned
          .filter((id) => ids.includes(id))
          .reverse()
          .map((id) => ({ type: 'pin' as const, id })),
      ])
    )
      setUndo(undefined);
  };
  const quiet = (targets: Conversation[]) => {
    const mute = targets.some((room) => !folders.quiet[room.id]);
    if (
      update(
        targets
          .filter((room) => Boolean(folders.quiet[room.id]) !== mute)
          .map((room) => ({ type: 'quiet', id: room.id })),
      )
    )
      choose([]);
  };
  const moveLabel = t(inArchive ? 'allo.inbox.unarchive' : 'allo.inbox.archive');
  const moveIcon = inArchive ? RiFolderOpenLine : RiArchiveLine;
  const unmute = picked.every((row) => folders.quiet[row.id]);

  const items: ListEntry[] = inboxOrder(sections.rows, feeds).map((entry): ListEntry => {
    const time = entry.at ? new Date(entry.at) : undefined;
    const stamp =
      time?.toDateString() === new Date().toDateString()
        ? time.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' })
        : time?.toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' });
    if (entry.kind === 'channel') {
      const { channel, text, medium, unread } = entry.row;
      const label =
        medium === 'image'
          ? t('allo.channels.photo')
          : medium === 'video'
            ? t('allo.channels.video')
            : t('allo.channels.file');
      const read = unread > 0 && !busy && !editingPins && !selecting;
      return {
        id: `channel:${channel.id}`,
        disabled: selecting || editingPins,
        onPress: () => navigate({ screen: 'channel', handle: channel.handle }),
        swipeActions: read
          ? { left: [{ key: 'read', label: t('allo.inbox.markRead'), icon: RiMailOpenLine }] }
          : undefined,
        onAction: (key) => {
          if (read && key === 'read') mark([], false, [entry.row]);
        },
        conversation: {
          kind: 'channel',
          name: channel.name || `@${channel.handle}`,
          avatar: channel.avatarUrl ?? undefined,
          muted: channel.viewer?.muted,
          unreadCount: unread,
          preview: medium
            ? { attachment: { kind: medium === 'image' ? 'photo' : medium, label } }
            : { text },
          time: stamp,
        },
      };
    }
    const row = entry.room;
    const id = row.id;
    const name = title(row);
    const message = last.get(id);
    const text = message ? turnPreview(message, callLabel(t, message, chat?.accountId ?? '')) : '';
    const checked = chosen.includes(id);
    const pinned = folders.pinned.includes(id);
    const muted = Boolean(folders.quiet[id]);
    const actions: ListAction[] = [];
    if (inspect)
      actions.push({ key: 'info', icon: RiInformationLine, label: t('allo.inbox.info') });
    if (!row.request)
      actions.push({ key: 'select', icon: RiCheckboxCircleLine, label: t('allo.inbox.select') });
    return {
      id,
      active: selected === id,
      onPress: () => activate(id),
      onLongPress: row.request || editingPins ? undefined : () => toggle(id),
      leading: (
        <ChatPortrait
          account={chat?.accountId}
          people={people}
          row={row}
          name={name}
          source={people.person(row.peer)?.avatar}
          onPress={inspect && !selecting && !editingPins ? () => inspect(id) : undefined}
        />
      ),
      ...(selecting
        ? {
            checked,
            selecting,
            onCheckedChange: () => toggle(id),
            selectionLabel: `${t(checked ? 'allo.inbox.deselect' : 'allo.inbox.select')} · ${name}`,
          }
        : {}),
      actions: selecting || editingPins ? [] : actions,
      swipeActions:
        row.request || selecting || editingPins
          ? undefined
          : {
              left: [
                { key: 'archive', label: moveLabel, icon: moveIcon, tone: 'accent' },
                {
                  key: 'read',
                  label: t(row.unread ? 'allo.inbox.markRead' : 'allo.inbox.markUnread'),
                  icon: row.unread ? RiMailOpenLine : RiMailLine,
                },
              ],
              right: [
                {
                  key: 'mute',
                  label: t(muted ? 'allo.inbox.unmute' : 'allo.inbox.mute'),
                  icon: muted ? RiVolumeUpLine : RiVolumeMuteLine,
                },
                {
                  key: 'pin',
                  label: t(pinned ? 'allo.inbox.unpin' : 'allo.inbox.pin'),
                  icon: pinned ? RiUnpinLine : RiPushpinLine,
                },
              ],
            },
      fullSwipeAction: { left: 'archive' },
      onAction: (key) => {
        if (key === 'info') return inspect?.(id);
        if (row.request) return;
        if (key === 'select') toggle(id);
        if (key === 'archive') archive([row]);
        if (key === 'mute') quiet([row]);
        if (key === 'pin') update({ type: 'pin', id });
        if (key === 'read') mark([row], !row.unread);
      },
      conversation: {
        kind: row.group ? 'group' : 'direct',
        name,
        time: stamp,
        preview: {
          text: message?.attachment ? undefined : text,
          sender:
            message && !message.call
              ? message.sender === chat?.accountId
                ? t('allo.inbox.you')
                : row.group
                  ? people.name(message.sender)
                  : undefined
              : undefined,
          attachment: message ? attachmentPreview(message, text) : undefined,
        },
        unreadCount: row.unread,
        muted,
        pinned,
      },
    };
  });
  const favorites = sections.favorites.length ? (
    <View
      className="flex-row flex-wrap px-2 py-2"
      onLayout={(event) =>
        setTile(
          Math.max(48, Math.min(96, Math.floor((event.nativeEvent.layout.width - 16) / 3) - 16)),
        )
      }
    >
      {sections.favorites.map((row) => {
        const name = title(row);
        const checked = chosen.includes(row.id);
        const label = editingPins
          ? 'allo.inbox.unpin'
          : selecting
            ? checked
              ? 'allo.inbox.deselect'
              : 'allo.inbox.select'
            : 'allo.inbox.open';
        return (
          <Pressable
            key={row.id}
            accessibilityRole={selecting ? 'checkbox' : 'button'}
            accessibilityState={selecting ? { checked } : { selected: selected === row.id }}
            accessibilityLabel={[t(label), name, row.unread ? t('allo.inbox.unread') : '']
              .filter(Boolean)
              .join(' · ')}
            onPress={() => activate(row.id)}
            onLongPress={editingPins ? undefined : () => toggle(row.id)}
            className="w-1/3 items-center gap-1 px-1 py-2"
          >
            <View pointerEvents="none">
              <ChatPortrait
                account={chat?.accountId}
                people={people}
                row={row}
                name={name}
                size={tile}
                source={people.person(row.peer)?.avatar}
              />
              <View
                className="absolute left-0 top-0 rounded-full"
                style={{ backgroundColor: theme.colors.background }}
              >
                {editingPins ? (
                  <RiSubtractLine width={22} height={22} fill={theme.colors.text} />
                ) : checked ? (
                  <RiCheckboxCircleFill width={22} height={22} fill={theme.colors.primary} />
                ) : row.unread && !selecting ? (
                  <UnreadBadge dot />
                ) : null}
              </View>
            </View>
            <Text numberOfLines={1} variant="body-regular" style={{ maxWidth: '100%' }}>
              {name}
            </Text>
          </Pressable>
        );
      })}
    </View>
  ) : undefined;
  const normal = !term && folder === 'all';
  const filters = [
    { key: 'all', label: t('allo.inbox.all') },
    { key: 'unread', label: t('allo.inbox.unread'), total: unread },
    { key: 'groups', label: t('allo.inbox.groups') },
    { key: 'archived', label: t('allo.inbox.archived'), total: archiveCount, icon: RiArchiveLine },
    { key: 'requests', label: t('allo.requests.title'), total: count, icon: RiMailLine },
  ];
  if (normal && !selecting && !editingPins) {
    for (const { icon: Icon, key, label, total } of filters) {
      if (!total || !Icon) continue;
      items.unshift({
        id: `folder:${key}`,
        label: `${label} · ${total}`,
        title: label,
        leading: (
          <View className="items-center justify-center" style={{ width: 42, height: 42 }}>
            <Icon width={22} height={22} fill={theme.colors.textSecondary} />
          </View>
        ),
        trailing: (
          <View aria-hidden>
            {key === 'archived' ? (
              <Text variant="caption-1-regular" style={{ color: theme.colors.textSecondary }}>
                {total}
              </Text>
            ) : (
              <UnreadBadge count={total} />
            )}
          </View>
        ),
        onPress: () => changeFolder(key),
      });
    }
  }
  const filtered = folder !== 'all';
  const pageTitle = filtered ? filters.find((item) => item.key === folder)?.label : t('tabs.chats');
  return (
    <View className="flex-1">
      <PageHeader
        safeArea={false}
        title={
          editingPins
            ? t('allo.inbox.editPins')
            : selecting
              ? t(picked.length === 1 ? 'allo.inbox.selectedChat' : 'allo.inbox.selectedChats', {
                  count: picked.length,
                })
              : pageTitle
        }
        titleAlign="start"
        onBack={clear ?? close ?? null}
        actions={
          editingPins ? (
            <Button
              appearance="plain"
              icon={RiCloseLine}
              accessibilityLabel={t('allo.inbox.finishEditing')}
              onPress={() => editPins(false)}
            />
          ) : selecting ? (
            <View className="flex-row items-center">
              <Button
                appearance="plain"
                icon={RiMailOpenLine}
                accessibilityLabel={t('allo.inbox.markRead')}
                onPress={() => mark(picked, false)}
              />
              <Button
                appearance="plain"
                icon={unmute ? RiVolumeUpLine : RiVolumeMuteLine}
                accessibilityLabel={t(unmute ? 'allo.inbox.unmute' : 'allo.inbox.mute')}
                onPress={() => quiet(picked)}
              />
              <Button
                appearance="plain"
                icon={moveIcon}
                accessibilityLabel={moveLabel}
                onPress={() => archive(picked)}
              />
            </View>
          ) : (
            <View className="flex-row items-center">
              <Button
                appearance="plain"
                icon={RiPhoneLine}
                accessibilityLabel={t('calls.title')}
                onPress={() => navigate({ screen: 'calls' })}
              />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    appearance="plain"
                    icon={RiFilter3Line}
                    accessibilityLabel={t('allo.inbox.options')}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent label={t('allo.inbox.options')}>
                  {filters
                    .filter((item) => item.key !== folder)
                    .map(({ key, label, total }) => (
                      <DropdownMenuItem key={key} onPress={() => changeFolder(key)}>
                        {total ? `${label} · ${total}` : label}
                      </DropdownMenuItem>
                    ))}
                  {matching.some((row) => !row.request && row.unread) ||
                  feeds.some((entry) => entry.unread) ? (
                    <DropdownMenuItem onPress={() => mark(matching, false, feeds)}>
                      {t('allo.inbox.readAll')}
                    </DropdownMenuItem>
                  ) : null}
                  {matching.some((row) => !row.request) ? (
                    <DropdownMenuItem
                      onPress={() =>
                        choose(matching.filter((row) => !row.request).map((row) => row.id))
                      }
                    >
                      {t('chatUI.selectAll')}
                    </DropdownMenuItem>
                  ) : null}
                  {sections.favorites.length ? (
                    <DropdownMenuItem onPress={() => editPins(true)}>
                      {t('allo.inbox.editPins')}
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem onPress={() => navigate({ screen: 'channels' })}>
                    {t('tabs.channels')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onPress={() => navigate({ screen: 'settings' })}>
                    {t('settings.title')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                appearance="plain"
                icon={RiEditBoxLine}
                accessibilityLabel={t('allo.inbox.newMessage')}
                onPress={compose}
              />
            </View>
          )
        }
      />
      {!selecting && !editingPins ? (
        <View className="px-3 py-2">
          <ChatSearchField
            value={query}
            onChangeText={search}
            placeholder={t('allo.inbox.search')}
          />
        </View>
      ) : null}
      <Notice message={failed ? 'actions.failed' : error} />
      <List
        items={items}
        header={favorites}
        scrollable
        style={{ flex: 1 }}
        empty={
          favorites ? undefined : normal ? (
            <EmptyState
              title={t('allo.inbox.empty')}
              description={t('allo.inbox.emptyHint')}
              action={{ label: t('allo.inbox.newMessage'), onPress: compose }}
            />
          ) : (
            <EmptyState
              title={t(folder === 'requests' ? 'allo.requests.empty' : 'allo.inbox.noMatches')}
            />
          )
        }
      />
      {undo && !selecting ? (
        <View className="flex-row items-center justify-center gap-1 p-2">
          <Button appearance="subtle" icon={moveIcon} onPress={restore}>
            {t('allo.inbox.undo')}
          </Button>
          <Button
            appearance="plain"
            icon={RiCloseLine}
            accessibilityLabel={t('actions.cancel')}
            onPress={() => setUndo(undefined)}
          />
        </View>
      ) : null}
    </View>
  );
}
