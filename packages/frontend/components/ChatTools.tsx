import { useMemo, useState } from 'react';
import { View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ChatSearchField } from '@oxy.so/bloom/chat-list';
import { EmojiPicker } from '@oxy.so/bloom/chat-composer';
import { Dialog } from '@oxy.so/bloom/dialog';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { emoji } from '@/lib/chat/emoji';
import type { ChatDraft } from '@/lib/chat/drafts';
import { folded, groupTitle } from '@/lib/chat/mailbox';
import { useSearchPeople, type usePeople } from '@/lib/people/usePeople';
import { useChats } from './Session';
import { useMailbox } from './Mailbox';
import { ChatPortrait } from './ChatPortrait';
import { Notice } from './State';

const placement = { base: 'bottom', md: 'center' } as const;

export function EmojiPanel({
  recent,
  select,
  close,
  reaction,
}: {
  recent: string[];
  select: (glyph: string) => void;
  close: () => void;
  reaction: boolean;
}) {
  const { t } = useTranslation();
  const { height } = useWindowDimensions();
  const groups = useMemo(
    () =>
      Object.entries(emoji).map(([key, items]) => ({
        key,
        label: t(`allo.inbox.${key}`),
        emojis: items.split(' '),
      })),
    [t],
  );
  const title = t(reaction ? 'allo.inbox.moreReactions' : 'chatUI.emoji');
  return (
    <Dialog
      open
      header={{ title, showClose: true }}
      onClose={close}
      placement={placement}
      maxWidth={410}
      scrollable={false}
    >
      <EmojiPicker
        groups={groups}
        frequentlyUsed={recent}
        embedded
        columns="auto"
        accessibilityLabel={title}
        onEscape={close}
        onSelectEmoji={select}
        height={Math.min(336, Math.round(height * 0.55))}
      />
    </Dialog>
  );
}

// A destination is a draft, never a transport command. Groups and the
// account-filtered people search use exactly the same access as NewChat.
export function ForwardPicker({
  people,
  words,
  open,
  close,
}: {
  people: ReturnType<typeof usePeople>;
  words: string;
  open: (room: string) => void;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [query, search] = useState('');
  const [error, fail] = useState('');
  const { state, chat } = useChats();
  const { drafts } = useMailbox();
  const term = folded(query);
  const result = useSearchPeople(query);
  const rooms = state.conversations.filter((room) => !room.request && !room.channelId);
  const known = new Set(state.conversations.filter((row) => !row.group).map((row) => row.peer));
  const choose = (id: string, draft: ChatDraft) => {
    if (!draft.append(words)) return fail('allo.inbox.forwardUnavailable');
    close();
    open(id);
  };
  const choices: ListEntry[] = [];
  for (const room of rooms) {
    const name = room.group
      ? groupTitle(room, chat?.accountId, people.name, t('allo.group.untitled'))
      : people.name(room.peer);
    const ids = room.group ? room.members : [room.peer];
    if (
      term &&
      !folded(name).includes(term) &&
      !ids.some((id) =>
        folded(`${people.name(id)} @${people.person(id)?.handle ?? ''}`).includes(term),
      )
    )
      continue;
    choices.push({
      id: room.id,
      title: name,
      label: t('allo.inbox.forwardTo', { name }),
      leading: (
        <ChatPortrait
          account={chat?.accountId}
          people={people}
          row={room}
          name={name}
          source={people.person(room.peer)?.avatar}
        />
      ),
      onPress: () =>
        choose(room.id, room.group ? drafts.for(room.id) : drafts.direct(room.peer, room.id)),
    });
  }
  for (const user of result.value ?? []) {
    if (known.has(user.id)) continue;
    choices.push({
      id: user.id,
      person: { name: user.displayName, avatar: 'avatar' in user ? user.avatar : undefined },
      label: t('allo.inbox.forwardTo', { name: user.displayName }),
      onPress: () => choose(user.id, drafts.direct(user.id)),
    });
  }
  return (
    <Dialog
      open
      placement={placement}
      header={{ title: t('allo.inbox.forward'), showClose: true }}
      onClose={close}
      maxWidth={500}
      scrollable={false}
    >
      <View className="gap-2">
        <ChatSearchField
          autoFocus
          placeholder={t('allo.inbox.nameOrGroup')}
          value={query}
          onChangeText={search}
        />
        <Notice message={error || (result.failed ? 'allo.send.failed' : '')} />
        <List
          scrollable
          height={320}
          items={choices}
          loading={!choices.length && result.pending}
          empty={<EmptyState title={t('allo.inbox.noMatches')} />}
        />
      </View>
    </Dialog>
  );
}
