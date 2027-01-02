import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Button } from '@oxy.so/bloom/button';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { Text } from '@oxy.so/bloom/typography';
import { TextField, TextFieldInput } from '@oxy.so/bloom/text-field';
import { confirm } from '@oxy.so/bloom/surfaces';
import { RiUserAddLine } from '@oxy.so/bloom/icons/RiUserAddLine';
import { groupMarks } from '@/lib/chat/mailbox';
import type { Conversation } from '@/lib/chat/record';
import type { usePeople } from '@/lib/people/usePeople';
import { useTask } from '@/lib/requests';
import { useMailbox } from '../Mailbox';
import { NewChat } from '../NewChat';
import { useChats } from '../Session';
import { Notice, Page } from '../State';
import { useChatBack } from '../useChatBack';

export function GroupEditor({
  room,
  people,
  close,
}: {
  room: Conversation;
  people: ReturnType<typeof usePeople>;
  close: () => void;
}) {
  const { t } = useTranslation();
  const { chat } = useChats();
  const { folders, update, failed } = useMailbox();
  const [name, rename] = useState(room.name);
  const [adding, setAdding] = useState(false);
  const { run, busy, error } = useTask();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const admin = !!chat && room.admins.includes(chat.accountId);
  const back = adding && admin ? () => setAdding(false) : close;
  useChatBack(back);
  if (!chat || !room.group || room.request || room.channelId) return null;
  const current = () => {
    const latest = chat.getSnapshot().conversations.find((row) => row.id === room.id);
    return live.current &&
      latest?.group &&
      !latest.request &&
      !latest.channelId &&
      latest.admins.includes(chat.accountId)
      ? latest
      : undefined;
  };
  if (adding && admin) {
    return (
      <NewChat
        add={{
          members: room.members,
          close: back,
          save: async (ids) => {
            const latest = current();
            if (!latest) return;
            await chat.setGroup(room.id, [...new Set([...latest.members, ...ids])]);
            if (live.current) setAdding(false);
          },
        }}
      />
    );
  }
  const members: ListEntry[] = room.members.map((id) => {
    const label = people.name(id);
    return {
      id,
      person: {
        name: label,
        avatar: people.person(id)?.avatar,
        subtitle: room.admins.includes(id) ? t('allo.group.admin') : undefined,
      },
      trailing:
        admin && id !== chat.accountId ? (
          <Button
            appearance="plain"
            disabled={busy}
            accessibilityLabel={t('allo.group.removePicked', { name: label })}
            onPress={() =>
              void run(async () => {
                const confirmed = await confirm({
                  title: t('allo.group.removeTitle', { name: label }),
                  description: t('allo.group.removeMessage'),
                  confirmLabel: t('allo.group.remove'),
                  destructive: true,
                });
                const latest = current();
                if (confirmed && latest?.members.includes(id))
                  await chat.setGroup(
                    room.id,
                    latest.members.filter((member) => member !== id),
                  );
              }, 'allo.group.failed')
            }
          >
            {t('allo.group.remove')}
          </Button>
        ) : undefined,
    };
  });
  return (
    <Page title={t(admin ? 'allo.inbox.editGroup' : 'allo.group.info')} onBack={back}>
      <List
        scrollable
        style={{ flex: 1 }}
        items={members}
        header={
          <View className="gap-3 px-4 py-3">
            <Notice message={error || (failed ? 'actions.failed' : '')} />
            <Text variant="body-regular" style={{ textAlign: 'center' }}>
              {t('allo.inbox.onDeviceIcon')}
            </Text>
            <View className="flex-row flex-wrap justify-center gap-1">
              {groupMarks.map((mark, index) => (
                <Button
                  key={mark}
                  accessibilityLabel={t('allo.inbox.useMark', { icon: mark })}
                  appearance={folders.marks[room.id] === index ? 'subtle' : 'plain'}
                  onPress={() => update({ type: 'mark', id: room.id, index })}
                >
                  {mark}
                </Button>
              ))}
            </View>
            {admin ? (
              <>
                <TextField>
                  <TextFieldInput
                    label={t('allo.group.name')}
                    value={name}
                    onValueChange={rename}
                    maxLength={100}
                  />
                </TextField>
                <Button
                  disabled={busy || name.trim() === room.name}
                  onPress={() =>
                    void run(async () => {
                      const latest = current();
                      if (!latest) return;
                      await chat.setGroup(room.id, latest.members, name.trim());
                      if (live.current) close();
                    }, 'allo.group.failed')
                  }
                >
                  {t('allo.group.saveName')}
                </Button>
                <Button
                  appearance="subtle"
                  leadingIcon={RiUserAddLine}
                  disabled={busy}
                  onPress={() => setAdding(true)}
                >
                  {t('allo.group.addMembers')}
                </Button>
              </>
            ) : null}
            <Text accessibilityRole="header" variant="headline-semibold">
              {t('allo.group.members')}
            </Text>
          </View>
        }
      />
    </Page>
  );
}
