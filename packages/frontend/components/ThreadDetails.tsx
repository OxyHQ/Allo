import { useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { Button } from '@oxy.so/bloom/button';
import { TextField, TextFieldInput } from '@oxy.so/bloom/text-field';
import { confirm } from '@oxy.so/bloom/surfaces';
import type { Conversation } from '@/lib/chat/record';
import { usePeople } from '@/lib/people/usePeople';
import { useTask, accountRequest } from '@/lib/requests';
import { router } from 'expo-router';
import { Text } from '@oxy.so/bloom/typography';
import { useMailbox } from './Mailbox';
import { groupMarks } from '@/lib/chat/mailbox';
import { chatPath, validId } from '@/lib/links';
import { useChats } from './Session';
import { home, Notice, Page } from './State';
import { NewChat } from './NewChat';

export function ThreadDetails({
  row,
  title,
  close,
}: {
  row: Conversation;
  title: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const { chat, state } = useChats();
  const { folders, update, failed } = useMailbox();
  const [section, open] = useState<'media' | 'files' | 'links' | 'rooms'>();
  const [name, rename] = useState(row.name);
  const [adding, openAdd] = useState(false);
  const { busy, error, run } = useTask();
  const people = usePeople(row.members);
  const admin = Boolean(chat && row.admins.includes(chat.accountId));
  if (!chat) return null;
  function action(task: () => Promise<void>) {
    return () => void run(task, 'allo.group.failed');
  }
  function leave() {
    if (!chat) return;
    void run(async () => {
      const accepted = await confirm({
        title: t(
          row.group
            ? 'allo.group.leaveTitle'
            : row.request
              ? 'allo.requests.deleteTitle'
              : 'allo.inbox.remove',
        ),
        description: row.group
          ? t('allo.group.leaveMessage')
          : row.request
            ? t('allo.requests.deleteMessage')
            : undefined,
        confirmLabel: t(row.group ? 'allo.group.leave' : 'allo.inbox.remove'),
        destructive: true,
      });
      if (accepted) {
        await chat.leave(row.id);
        update({ type: 'remove', id: row.id });
        home();
      }
    }, 'allo.requests.failed');
  }
  if (adding && admin)
    return (
      <NewChat
        add={{
          members: row.members,
          save: async (ids) => {
            await chat.setGroup(row.id, [...row.members, ...ids]);
            openAdd(false);
          },
          close: () => openAdd(false),
        }}
      />
    );
  const items: ListEntry[] = [];
  if (!row.request) {
    const history = state.messages
      .filter((m) => m.conversationId === row.id && !m.pending && validId(m.id))
      .reverse();
    const sections = {
      media: {
        title: t('allo.attachment.photos'),
        rows: history.filter((m) => m.attachment && m.attachment.kind !== 'file'),
      },
      files: {
        title: t('allo.profile.files'),
        rows: history.filter((m) => m.attachment?.kind === 'file'),
      },
      links: {
        title: t('allo.profile.links'),
        rows: history.filter((m) => /\bhttps?:\/\/\S+/i.test(m.text)),
      },
    };
    const rooms = row.group
      ? []
      : state.conversations.filter(
          (other) =>
            other.group && !other.channelId && !other.request && other.members.includes(row.peer),
        );
    if (section) {
      const entries: ListEntry[] =
        section === 'rooms'
          ? rooms.map((room) => ({
              id: room.id,
              title: room.name || t('allo.group.untitled'),
              onPress: () => router.push(chatPath(room.id)),
            }))
          : sections[section].rows.map((message) => ({
              id: message.id,
              title: message.attachment?.name || message.text,
              supporting: new Date(message.at).toLocaleDateString(),
              onPress: () =>
                router.push({
                  pathname: '/c/[id]/[messageId]',
                  params: { id: row.id, messageId: message.id },
                }),
            }));
      return (
        <Page
          title={section === 'rooms' ? t('allo.inbox.sharedGroups') : sections[section].title}
          onBack={() => open(undefined)}
        >
          <List items={entries} scrollable />
        </Page>
      );
    }
    const pin = folders.pinned.includes(row.id);
    const archived = folders.archived.includes(row.id);
    items.push(
      {
        id: 'pin',
        title: t(pin ? 'allo.inbox.unpin' : 'allo.inbox.pin'),
        onPress: () => update({ type: 'pin', id: row.id }),
      },
      {
        id: 'mute',
        title: t(folders.quiet[row.id] ? 'allo.profile.soundOn' : 'allo.profile.soundOff'),
        onPress: () => update({ type: 'quiet', id: row.id }),
      },
      {
        id: 'archive',
        title: t(archived ? 'allo.inbox.unarchive' : 'allo.inbox.archive'),
        onPress: () => {
          if (update({ type: 'archive', id: row.id })) home();
        },
      },
    );
    for (const key of ['media', 'files', 'links'] as const) {
      const { title, rows } = sections[key];
      if (rows.length)
        items.push({ id: key, title, supporting: String(rows.length), onPress: () => open(key) });
    }
    if (rooms.length)
      items.push({
        id: 'rooms',
        title: t('allo.inbox.sharedGroups'),
        supporting: String(rooms.length),
        onPress: () => open('rooms'),
      });
  }
  if (row.group) {
    if (admin)
      items.push({
        id: 'add',
        title: t('allo.group.addMembers'),
        onPress: () => openAdd(true),
        disabled: busy,
      });
    for (const id of row.members) {
      const name = people.name(id);
      items.push({
        id,
        person: {
          name,
          avatar: people.person(id)?.avatar,
          subtitle: row.admins.includes(id) ? t('allo.group.admin') : undefined,
        },
        trailing:
          admin && id !== chat.accountId ? (
            <Button
              appearance="plain"
              disabled={busy}
              onPress={action(async () => {
                if (
                  await confirm({
                    title: t('allo.group.removeTitle', { name }),
                    description: t('allo.group.removeMessage'),
                    confirmLabel: t('allo.group.remove'),
                    destructive: true,
                  })
                ) {
                  await chat.setGroup(
                    row.id,
                    row.members.filter((account) => account !== id),
                  );
                }
              })}
            >
              {t('allo.group.remove')}
            </Button>
          ) : undefined,
      });
    }
  } else if (row.peer !== chat.accountId) {
    items.push({
      id: 'block',
      title: t('allo.requests.block'),
      disabled: busy,
      onPress: action(async () => {
        if (
          await confirm({
            title: t('allo.requests.blockTitle', { name: title }),
            description: t('allo.requests.blockMessage'),
            destructive: true,
            confirmLabel: t('allo.requests.block'),
          })
        ) {
          await accountRequest(chat.accountId, '/api/profile/blocks', 'POST', {
            blockedId: row.peer,
          });
          if (row.request) {
            await chat.leave(row.id);
            update({ type: 'remove', id: row.id });
          }
          home();
        }
      }),
    });
  }
  if (!row.request)
    items.push({
      id: 'unread',
      title: t('allo.inbox.markUnread'),
      disabled: busy,
      onPress: action(async () => {
        await chat.markRead(row.id, true);
        home();
      }),
    });
  if (row.groupId)
    items.push({
      id: 'leave',
      title: t(row.group ? 'allo.group.leave' : 'allo.inbox.remove'),
      onPress: leave,
      disabled: busy,
    });
  return (
    <Page title={title} onBack={close}>
      <Notice message={error || (failed ? 'actions.failed' : '')} />
      {row.group && !row.request ? (
        <View className="items-center gap-1 px-4 py-2">
          <Text variant="body-regular">{t('allo.inbox.onDeviceIcon')}</Text>
          <View className="flex-row flex-wrap justify-center gap-1">
            {groupMarks.map((mark, index) => (
              <Button
                key={mark}
                accessibilityLabel={t('allo.inbox.useMark', { icon: mark })}
                appearance={folders.marks[row.id] === index ? 'subtle' : 'plain'}
                onPress={() => update({ type: 'mark', id: row.id, index })}
              >
                {mark}
              </Button>
            ))}
          </View>
        </View>
      ) : null}
      {admin ? (
        <View className="gap-2 px-4 py-3">
          <TextField>
            <TextFieldInput
              label={t('allo.group.name')}
              value={name}
              onValueChange={rename}
              maxLength={100}
            />
          </TextField>
          <Button
            disabled={busy || name.trim() === row.name}
            onPress={action(async () => {
              await chat.setGroup(row.id, row.members, name.trim());
            })}
          >
            {t('allo.group.saveName')}
          </Button>
        </View>
      ) : null}
      <List scrollable items={items} />
    </Page>
  );
}
