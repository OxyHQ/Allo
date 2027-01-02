import { useAlloHost } from '../lib/host';
import { useState } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Button } from '@oxy.so/bloom/button';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { confirm } from '@oxy.so/bloom/surfaces';
import { TextField, TextFieldInput } from '@oxy.so/bloom/text-field';
import type { Channel } from '@allo/shared-types';
import { useTask, useRead } from '@/lib/requests';
import { usePeople } from '@/lib/people/usePeople';
import { channelTarget, useOwners, useReader, type ChannelPage } from '@/lib/channels';
import { pickPublic, uploadPublic } from '@/lib/files/public';
import { useChats } from './Session';
import { Notice, Page, Failure } from './State';

interface Props {
  channel?: Channel;
  close: () => void;
  refresh?: () => void;
}
export function ChannelForm({ channel, close, refresh }: Props) {
  const { t } = useTranslation();
  const { navigate } = useAlloHost();
  const reader = useReader();
  const { chat } = useChats();
  const choices = useOwners();
  const [owner, select] = useState(channel?.ownerAccountId ?? reader.account ?? '');
  const [name, rename] = useState(channel?.name ?? '');
  const [handle, setHandle] = useState(channel?.handle ?? '');
  const [about, describe] = useState(channel?.description ?? '');
  const [avatarUrl, picture] = useState(channel?.avatarUrl);
  const [isPrivate, privateMode] = useState(channel?.kind === 'private');
  const { run, error, busy } = useTask();
  const valid = /^[a-z0-9_]{3,32}$/.test(handle);
  const canCreatePrivate = Platform.OS === 'android' && chat?.getSnapshot().phase === 'ready';
  const requests = useRead(
    channel && isPrivate ? 'follow-requests:' + channel.id : null,
    async () => {
      if (!channel) return [];
      const answer = await reader.read<ChannelPage<{ accountId: string }>>(
        channelTarget(channel) + '/requests',
      );
      return answer.items.map((row) => row.accountId);
    },
  );
  const people = usePeople(requests.value ?? []);
  const save = () =>
    void run(async () => {
      const fields = { name: name.trim(), description: about.trim(), avatarUrl };
      if (channel) {
        await reader.write(channelTarget(channel), 'PATCH', fields);
        refresh?.();
        close();
        return;
      }
      const create = { ...fields, ownerAccountId: owner, handle };
      if (isPrivate) {
        if (!chat || !canCreatePrivate) throw new Error('no_private_device');
        await chat.newPrivateChannel('channel:' + handle, create);
      } else await reader.write('', 'POST', { ...create, kind: 'standard' });
      navigate({ screen: 'channel', handle }, 'replace');
    }, 'allo.channels.failed');
  const remove = () =>
    void run(async () => {
      if (
        channel &&
        (await confirm({
          destructive: true,
          title: t('allo.channels.settings.deleteTitle'),
          confirmLabel: t('allo.channels.settings.delete'),
          description: t('allo.channels.settings.deleteMessage'),
        }))
      ) {
        await reader.write(channelTarget(channel), 'DELETE');
        navigate({ screen: 'channels' }, 'replace');
      }
    }, 'allo.channels.failed');
  const avatar = () =>
    void run(async () => {
      const asset = (await pickPublic(true))[0];
      if (asset && reader.account) picture((await uploadPublic(reader.client, asset)).url);
    }, 'allo.channels.failed');
  const decide = (id: string, approve: boolean) =>
    void run(async () => {
      if (!channel) return;
      await reader.write(
        channelTarget(channel) +
          '/requests/' +
          encodeURIComponent(id) +
          '/' +
          (approve ? 'approve' : 'decline'),
        'POST',
      );
      if (approve && chat && channel.conversationId)
        await chat.privateChannel(channel.conversationId);
      requests.refresh();
    }, 'allo.channels.requests.failed');
  const rows: ListEntry[] = choices.map((choice) => ({
    id: choice.id,
    title: choice.name,
    role: 'radio',
    checked: owner === choice.id,
    onPress: () => select(choice.id),
  }));
  return (
    <Page
      title={t(channel ? 'allo.channels.settings.title' : 'allo.channels.create.title')}
      onBack={close}
    >
      <ScrollView keyboardShouldPersistTaps="handled">
        <View className="gap-4 p-4">
          {!channel && choices.length > 1 ? (
            <List
              sections={[{ id: 'accounts', title: t('allo.channels.create.owner'), items: rows }]}
            />
          ) : null}
          <TextField>
            <TextFieldInput
              label={t('allo.channels.create.name')}
              value={name}
              onValueChange={rename}
              maxLength={80}
            />
          </TextField>
          {!channel ? (
            <TextField>
              <TextFieldInput
                label={t('allo.channels.create.handle')}
                value={handle}
                onValueChange={(v) => setHandle(v.toLowerCase().replace(/^@/, ''))}
                maxLength={32}
                autoCapitalize="none"
                placeholder={t('allo.channels.create.handleRule')}
              />
            </TextField>
          ) : null}
          <TextField>
            <TextFieldInput
              label={t('allo.channels.create.about')}
              value={about}
              onValueChange={describe}
              maxLength={500}
              multiline
            />
          </TextField>
          <Button appearance="subtle" disabled={busy} onPress={avatar}>
            {t(
              avatarUrl ? 'allo.channels.create.changePicture' : 'allo.channels.create.addPicture',
            )}
          </Button>
          {avatarUrl ? (
            <Button appearance="plain" onPress={() => picture(null)}>
              {t('allo.channels.settings.removePicture')}
            </Button>
          ) : null}
          {!channel ? (
            <List
              items={[
                {
                  id: 'standard',
                  title: t('allo.channels.create.standard'),
                  supporting: t('allo.channels.create.standardDesc'),
                  role: 'radio',
                  checked: !isPrivate,
                  onPress: () => privateMode(false),
                },
                {
                  id: 'private',
                  title: t('allo.channels.create.private'),
                  supporting: t(
                    canCreatePrivate
                      ? 'allo.channels.create.privateDesc'
                      : 'allo.channels.create.privateUnavailable',
                  ),
                  role: 'radio',
                  checked: isPrivate,
                  disabled: !canCreatePrivate,
                  onPress: () => privateMode(true),
                },
              ]}
            />
          ) : null}
          <Notice message={error} />
          <Button disabled={busy || !valid || !name.trim() || !owner} onPress={save}>
            {t(channel ? 'allo.inbox.saveChanges' : 'allo.channels.create.submit')}
          </Button>
          {channel && isPrivate ? (
            <List
              loading={requests.pending}
              sections={[
                {
                  id: 'requests',
                  title: t('allo.channels.requests.title'),
                  items: (requests.value ?? []).map((id) => ({
                    id,
                    title: people.name(id),
                    trailing: (
                      <View className="flex-row">
                        <Button
                          appearance="plain"
                          disabled={busy}
                          onPress={() => decide(id, false)}
                        >
                          {t('allo.channels.requests.decline')}
                        </Button>
                        <Button disabled={busy} onPress={() => decide(id, true)}>
                          {t('allo.channels.requests.approve')}
                        </Button>
                      </View>
                    ),
                  })),
                },
              ]}
              empty={
                requests.failed ? (
                  <Failure message="allo.channels.requests.failed" retry={requests.refresh} />
                ) : (
                  <Notice message="allo.channels.requests.empty" />
                )
              }
            />
          ) : null}
          {channel ? (
            <Button appearance="plain" disabled={busy} onPress={remove}>
              {t('allo.channels.settings.delete')}
            </Button>
          ) : null}
        </View>
      </ScrollView>
    </Page>
  );
}
