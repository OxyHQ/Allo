import { useAlloHost } from '../../lib/host';
import { useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Button } from '@oxy.so/bloom/button';
import { ChatFolderTabs, ChatSearchField } from '@oxy.so/bloom/chat-list';
import { ChatBackground, ChatSplitLayout, CHAT_SPLIT_BREAKPOINT } from '@oxy.so/bloom/chat-screen';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { ResponsiveGrid } from '@oxy.so/bloom/grid';
import { GroupedSection, GroupedSectionItem } from '@oxy.so/bloom/grouped-section';
import { RiPhoneLine } from '@oxy.so/bloom/icons/RiPhoneLine';
import { RiVideoOnLine } from '@oxy.so/bloom/icons/RiVideoOnLine';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { PageHeader } from '@oxy.so/bloom/page-header';
import { Text } from '@oxy.so/bloom/typography';
import { useTheme } from '@oxy.so/bloom/theme';
import { callHistory, supportsCall, type CallEntry } from '@/lib/calls/history';
import { callLabel } from '@/lib/calls/log';
import { folded, groupTitle, mailboxAccounts } from '@/lib/chat/mailbox';
import { directRoom, otherMembers } from '@/lib/chat/profile';
import type { Conversation } from '@/lib/chat/record';
import { chatPath } from '@/lib/links';
import { usePeople } from '@/lib/people/usePeople';
import { useMailbox } from '../Mailbox';
import { useChats } from '../Session';
import { Notice } from '../State';
import { ContactPanel, ContactPortrait, FavoritePortrait } from '../profile/ContactPanel';
import { useChatBack } from '../useChatBack';
import { useCalls } from './CallActions';

type Choice = { room: Conversation; entry?: CallEntry };
type Filter = 'recent' | 'missed' | 'contacts';
const keyOf = ({ room, entry }: Choice) => (entry ? entry.message.id : room.id);

/** Reading a row selects it. Only the labelled call controls can place a call. */
export function CallHistory() {
  const { t, i18n } = useTranslation();
  const { home } = useAlloHost();
  const { chat, state } = useChats();
  const { colors } = useTheme();
  const account = chat?.accountId ?? '';
  const { folders, failed } = useMailbox();
  const calls = useCalls();
  const [filter, setFilter] = useState<Filter>('recent');
  const [query, search] = useState('');
  const [video, toggleVideo] = useState(false);
  const [selection, select] = useState<string | null>();
  const contacts = filter === 'contacts';
  const voiceOrVideo = video ? 'video' : 'voice';
  const Glyph = video ? RiVideoOnLine : RiPhoneLine;
  const rooms = useMemo(
    () => state.conversations.filter((room) => !room.request && !room.channelId),
    [state.conversations],
  );
  const log = useMemo(
    () => callHistory(rooms, state.messages, account),
    [rooms, state.messages, account],
  );
  const accounts = useMemo(() => mailboxAccounts(rooms), [rooms]);
  const people = usePeople(accounts);
  const name = (room: Conversation) =>
    room.group
      ? groupTitle(room, account, people.name, t('allo.group.untitled'))
      : people.person(room.peer)?.displayName || t('calls.someone');
  const term = folded(query);
  const matches = (room: Conversation) =>
    !term ||
    folded(name(room)).includes(term) ||
    (!room.group && folded(`@${people.person(room.peer)?.handle ?? ''}`).includes(term));
  const choices: Choice[] = contacts
    ? rooms
        .filter((room) => !room.group && room.peer && room.peer !== account && matches(room))
        .sort((a, b) => name(a).localeCompare(name(b), i18n.language))
        .map((room) => ({ room }))
    : log
        .filter((entry) => (filter !== 'missed' || entry.missed) && matches(entry.room))
        .map((entry) => ({ room: entry.room, entry }));
  const selected = choices.find((option) => keyOf(option) === selection);
  const shown = selection === undefined ? choices[0] : selected;
  const byId = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms]);
  const pinned =
    filter === 'recent'
      ? folders.pinned.flatMap((id) => {
          const room = byId.get(id);
          return room && matches(room) && supportsCall(room, account) ? [room] : [];
        })
      : [];
  const stamp = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    [i18n.language],
  );
  const close = () => select(null);
  const navigate = (key: Filter) => {
    setFilter(key);
    select(undefined);
    search('');
  };
  const goBack = selected
    ? close
    : query
      ? () => search('')
      : filter !== 'recent'
        ? () => navigate('recent')
        : home;
  useChatBack(goBack);
  const unavailable = !calls.start || !state.connected;
  const callButton = (room: Conversation, entry?: CallEntry) => {
    if (!supportsCall(room, account)) return undefined;
    const mode = entry?.log.mode ?? voiceOrVideo;
    return (
      <Button
        appearance="subtle"
        icon={mode === 'video' ? RiVideoOnLine : RiPhoneLine}
        disabled={unavailable}
        accessibilityLabel={t(
          entry
            ? 'calls.callBack'
            : mode === 'video'
              ? 'allo.profile.callVideo'
              : 'allo.profile.callAudio',
          { name: name(room) },
        )}
        onPress={() => calls.start?.(room.id, mode)}
      />
    );
  };
  const items: ListEntry[] = choices.map((choice) => {
    const { room, entry } = choice;
    const id = keyOf(choice);
    const label = name(room);
    const handle = people.person(room.peer)?.handle;
    const summary = entry
      ? [callLabel(t, entry.message, account), stamp.format(entry.message.at)].join(' · ')
      : handle
        ? `@${handle}`
        : undefined;
    return {
      id,
      active: shown && keyOf(shown) === id,
      title: label,
      leading: (
        <ContactPortrait room={room} peer={room.peer} name={label} people={people} size={48} />
      ),
      label: entry ? [label, summary].join(', ') : t('profileUI.viewContact', { name: label }),
      supporting: entry?.missed ? (
        <Text variant="body-2-regular" style={{ color: colors.negative }}>
          {summary}
        </Text>
      ) : (
        summary
      ),
      supportingLines: 2,
      onPress: () => select(id),
      trailing: callButton(room, entry),
    };
  });
  const searchLabel = t(contacts ? 'profileUI.searchContacts' : 'profileUI.searchCalls');
  const tabLabel = t(contacts ? 'profileUI.contacts' : 'calls.title');
  const list = (
    <View className="flex-1">
      <PageHeader
        safeArea={false}
        title={tabLabel}
        onBack={goBack}
        actions={
          filter !== 'missed' ? (
            <Button
              appearance="plain"
              pressed={video}
              icon={Glyph}
              accessibilityLabel={t(video ? 'profileUI.audioMode' : 'profileUI.videoMode')}
              onPress={() => toggleVideo(!video)}
            />
          ) : undefined
        }
      />
      <View className="px-3 py-2">
        <ChatSearchField
          value={query}
          placeholder={searchLabel}
          onChangeText={(text) => {
            search(text);
            select(undefined);
          }}
        />
      </View>
      <ChatFolderTabs
        accessibilityLabel={t('calls.title')}
        value={filter}
        onValueChange={(key) => {
          if (key === 'recent' || key === 'missed' || key === 'contacts') navigate(key);
        }}
        folders={[
          { key: 'recent', label: t('profileUI.recent') },
          { key: 'missed', label: t('profileUI.missed') },
          { key: 'contacts', label: t('profileUI.contacts') },
        ]}
      />
      <List
        items={items}
        scrollable
        style={{ flex: 1 }}
        testID="calls-list"
        header={
          pinned.length ? (
            <View className="gap-2 px-3 py-3">
              <ResponsiveGrid maxColumns={4} minItemWidth={58} gap={8}>
                {pinned.map((room) => {
                  const label = name(room);
                  return (
                    <Pressable
                      key={room.id}
                      accessibilityRole="button"
                      disabled={unavailable}
                      accessibilityLabel={t(
                        video ? 'allo.profile.callVideo' : 'allo.profile.callAudio',
                        { name: label },
                      )}
                      accessibilityState={{ disabled: unavailable }}
                      onPress={() => calls.start?.(room.id, voiceOrVideo)}
                      className="items-center gap-1"
                      style={({ pressed }) => ({ opacity: unavailable || pressed ? 0.55 : 1 })}
                    >
                      <FavoritePortrait room={room} name={label} people={people} />
                      <View className="w-full flex-row items-center justify-center gap-1">
                        <Glyph width={12} height={12} fill={colors.textSecondary} />
                        <Text
                          variant="caption-1-medium"
                          numberOfLines={1}
                          style={{ flexShrink: 1, minWidth: 0, color: colors.textSecondary }}
                        >
                          {room.group ? label : label.trim().split(/\s+/u)[0]}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </ResponsiveGrid>
              <Text variant="headline-semibold" accessibilityRole="header">
                {t('profileUI.recent')}
              </Text>
            </View>
          ) : undefined
        }
        empty={
          <EmptyState
            title={t(
              term
                ? 'allo.inbox.noMatches'
                : contacts
                  ? 'profileUI.noContacts'
                  : filter === 'missed'
                    ? 'profileUI.noMissed'
                    : 'calls.empty',
            )}
            description={!term && filter === 'recent' ? t('calls.cannotRingClosed') : undefined}
          />
        }
      />
    </View>
  );
  const room = shown?.room;
  const records = shown?.entry ? [shown.entry] : log.filter((item) => item.room.id === room?.id);
  const members = room?.group ? otherMembers(room, account) : [];
  return (
    <ChatSplitLayout
      list={list}
      pane={selected ? 'conversation' : 'list'}
      breakpoint={CHAT_SPLIT_BREAKPOINT}
      defaultListWidth={376}
      testID="calls-layout"
    >
      {room ? (
        <ContactPanel
          key={keyOf(shown)}
          callDetail
          room={room}
          peer={room.peer}
          title={t(contacts ? 'profileUI.contact' : 'profileUI.details')}
          name={name(room)}
          people={people}
          close={close}
          message={() => router.push(chatPath(room.id))}
        >
          <View className="gap-4">
            <Notice message={failed ? 'actions.failed' : ''} />
            <GroupedSection variant="filled" title={t('profileUI.recent')}>
              {records.length ? (
                records.map(({ message, log, missed }) => {
                  const Icon = log.mode === 'video' ? RiVideoOnLine : RiPhoneLine;
                  return (
                    <GroupedSectionItem
                      key={message.id}
                      icon={
                        <Icon
                          width={20}
                          height={20}
                          fill={missed ? colors.negative : colors.textSecondary}
                        />
                      }
                      title={callLabel(t, message, account)}
                      titleNumberOfLines={2}
                      description={stamp.format(message.at)}
                      showChevron={false}
                    />
                  );
                })
              ) : (
                <GroupedSectionItem title={t('profileUI.noCalls')} showChevron={false} />
              )}
            </GroupedSection>
            {members.length ? (
              <GroupedSection variant="filled" title={t('allo.inbox.groupWithYou')}>
                {members.map((id) => {
                  const direct = directRoom(rooms, id);
                  const label = people.person(id)?.displayName || t('calls.someone');
                  return (
                    <GroupedSectionItem
                      key={id}
                      title={label}
                      icon={<ContactPortrait peer={id} name={label} people={people} size={40} />}
                      showChevron={false}
                      rightElement={direct ? callButton(direct) : undefined}
                    />
                  );
                })}
              </GroupedSection>
            ) : null}
          </View>
        </ContactPanel>
      ) : (
        <ChatBackground style={{ flex: 1, justifyContent: 'center' }}>
          <EmptyState title={t(contacts ? 'profileUI.chooseContact' : 'profileUI.chooseCall')} />
        </ChatBackground>
      )}
    </ChatSplitLayout>
  );
}
