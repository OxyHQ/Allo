import { useAlloHost } from '../lib/host';
import { useTranslation } from 'react-i18next';
import { router } from 'expo-router';
import { OxySignInButton, useOxy } from '@oxy.so/services/ui/client';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { Button } from '@oxy.so/bloom/button';
import { Switch } from '@oxy.so/bloom/switch';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { confirm } from '@oxy.so/bloom/surfaces';
import { usePeople } from '@/lib/people/usePeople';
import { useRead, useTask, accountRequest, useAlloAccount } from '../lib/requests';
import { entitled, readQuality, writeQuality, type Quality } from '@/lib/files/quality';
import { useMailbox } from './Mailbox';
import { useChats } from './Session';
import { Failure, Notice } from './State';
import { useSounds, setSounds } from './Effects';

export function General() {
  const { t } = useTranslation();
  const { home } = useAlloHost();
  const { reset } = useMailbox();
  const { user, logout, openAccountDialog } = useOxy();
  const { chat } = useChats();
  const { busy, error, run } = useTask();
  function signOut() {
    void run(async () => {
      if (
        !(await confirm({
          title: t('settings.general.logout'),
          description: t('settings.general.logoutConfirm'),
          destructive: true,
          confirmLabel: t('settings.general.logout'),
        }))
      )
        return;
      if (chat?.getSnapshot().phase === 'ready')
        await chat.push().catch(() => console.warn('Allo could not clear the notification token'));
      await logout();
      reset();
      home();
    }, 'actions.failed');
  }
  return (
    <>
      <Notice message={error} />
      <List
        items={[
          {
            id: 'account',
            person: {
              name: user?.name?.displayName || user?.username || t('settings.general.account'),
              avatar: user?.avatar ?? undefined,
              subtitle: user?.username ? '@' + user.username : undefined,
            },
            trailing: (
              <Button appearance="plain" onPress={() => openAccountDialog('accounts')}>
                {t('settings.general.change')}
              </Button>
            ),
          },
          {
            id: 'language',
            title: t('settings.general.language'),
            supporting: t('settings.general.languageHint'),
            onPress: () => openAccountDialog('accounts'),
          },
          { id: 'logout', title: t('settings.general.logout'), disabled: busy, onPress: signOut },
        ]}
      />
    </>
  );
}
export function Devices() {
  const { t, i18n } = useTranslation();
  const { chat, state } = useChats();
  const answer = useRead(chat ? 'devices:' + state.deviceId : null, async () => chat?.devices());
  const { busy, run, error } = useTask();
  if (answer.failed || !chat)
    return <Failure message="allo.devices.loadFailed" retry={answer.refresh} />;
  const rows: ListEntry[] = (answer.value ?? []).map((device) => {
    const name = device.displayName || device.platform;
    const current = device.id === state.deviceId;
    return {
      id: device.id,
      title: name,
      supporting: current
        ? t('allo.devices.thisDevice')
        : device.lastSeenAt
          ? t('allo.devices.lastSeen', {
              when: new Date(device.lastSeenAt).toLocaleString(i18n.language),
            })
          : t('allo.devices.waiting'),
      trailing: current ? undefined : (
        <Button
          appearance="plain"
          disabled={busy}
          onPress={() =>
            void run(async () => {
              if (
                await confirm({
                  title: t('allo.devices.removeTitle', { name }),
                  description: t('allo.devices.removeMessage'),
                  destructive: true,
                  confirmLabel: t('allo.devices.remove'),
                })
              ) {
                await chat.removeDevice(device.id);
                answer.refresh();
              }
            }, 'allo.devices.removeFailed')
          }
        >
          {t('allo.devices.remove')}
        </Button>
      ),
    };
  });
  return (
    <>
      <Notice message="allo.devices.about" />
      <Notice message={error} />
      <List
        scrollable
        loading={answer.pending}
        items={rows}
        empty={
          <EmptyState title={t('allo.devices.empty')} description={t('allo.devices.emptyHint')} />
        }
      />
    </>
  );
}

interface Choices {
  whoCanMessage: 'everyone' | 'following' | 'nobody';
  showOnlineStatus: boolean;
  relayCalls: boolean;
}
export function Privacy() {
  const { user } = useOxy();
  const { t } = useTranslation();
  const { busy, error, run } = useTask();
  const account = useAlloAccount(user?.id ?? '');
  const answer = useRead('privacy', async () => {
    const data = await accountRequest<{ data: { privacy: Choices } }>(
      account,
      '/api/profile/settings/me',
    );
    return data.data.privacy;
  });
  if (answer.failed) return <Failure message="settings.privacy.loadError" retry={answer.refresh} />;
  function set(privacy: Partial<Choices>) {
    void run(async () => {
      await accountRequest(account, '/api/profile/settings', 'PUT', { privacy });
      answer.refresh();
    }, 'settings.privacy.updateError');
  }
  const values = ['everyone', 'following', 'nobody'] as const;
  const who: ListEntry[] = values.map((choice) => ({
    id: choice,
    title: t('allo.chatSettings.' + choice),
    supporting: t('allo.chatSettings.' + choice + 'Hint'),
    role: 'radio',
    checked: answer.value?.whoCanMessage === choice,
    disabled: busy,
    onPress: () => set({ whoCanMessage: choice }),
  }));
  const status = t('settings.privacy.showOnlineStatus');
  return (
    <>
      <Notice message={error} />
      <List
        scrollable
        loading={answer.pending}
        sections={[
          { id: 'who', title: t('settings.privacy.whoCanMessage'), items: who },
          {
            id: 'other',
            items: [
              {
                id: 'online',
                title: status,
                supporting: t('settings.privacy.showOnlineStatusDesc'),
                trailing: (
                  <Switch
                    checked={answer.value?.showOnlineStatus}
                    accessibilityLabel={status}
                    disabled={busy}
                    onCheckedChange={(on) => set({ showOnlineStatus: on })}
                  />
                ),
              },
              {
                id: 'relay-calls',
                title: t('calls.relay'),
                supporting: t('calls.relayHint'),
                trailing: (
                  <Switch
                    checked={answer.value?.relayCalls}
                    accessibilityLabel={t('calls.relay')}
                    disabled={busy}
                    onCheckedChange={(relayCalls) => set({ relayCalls })}
                  />
                ),
              },
              {
                id: 'blocked',
                title: t('settings.privacy.blocked'),
                supporting: t('settings.privacy.blockedDesc'),
                onPress: () => router.push('/settings/blocked'),
              },
            ],
          },
        ]}
      />
    </>
  );
}
export function Blocked() {
  const { user } = useOxy();
  const { t } = useTranslation();
  const { busy, error, run } = useTask();
  const account = useAlloAccount(user?.id ?? '');
  const answer = useRead('blocks', async () => {
    const data = await accountRequest<{ data: { blockedUsers: string[] } }>(
      account,
      '/api/profile/blocks',
    );
    return data.data.blockedUsers;
  });
  const people = usePeople(answer.value ?? []);
  if (answer.failed)
    return <Failure message="settings.privacy.blockedLoadError" retry={answer.refresh} />;
  const rows: ListEntry[] = (answer.value ?? []).map((id) => ({
    id,
    person: { name: people.name(id), avatar: people.person(id)?.avatar },
    trailing: (
      <Button
        appearance="plain"
        disabled={busy}
        onPress={() =>
          void run(async () => {
            await accountRequest(
              account,
              '/api/profile/blocks/' + encodeURIComponent(id),
              'DELETE',
            );
            answer.refresh();
          }, 'settings.privacy.unblockError')
        }
      >
        {t('settings.privacy.unblock')}
      </Button>
    ),
  }));
  return (
    <>
      <Notice message={error} />
      <List
        scrollable
        loading={answer.pending}
        items={rows}
        empty={<EmptyState title={t('settings.privacy.noBlocked')} />}
      />
    </>
  );
}
export function ChatSettings() {
  const { user } = useOxy();
  const { t } = useTranslation();
  const sounds = useSounds();
  const account = useAlloAccount(user?.id ?? '');
  const level = useRead('upload-quality', () => readQuality(account));
  const plus = useRead('plus', () => entitled(account));
  const { run, busy, error } = useTask();
  const options: Quality[] = ['standard', 'hd', 'original'];
  const sound = t('settings.chats.sounds');
  const selected = level.value === 'original' && !plus.value ? 'hd' : level.value;
  return (
    <>
      <Notice message={error} />
      <List
        scrollable
        sections={[
          {
            id: 'options',
            items: [
              {
                id: 'sounds',
                title: sound,
                trailing: (
                  <Switch
                    checked={sounds}
                    accessibilityLabel={sound}
                    onCheckedChange={(on) => void run(() => setSounds(on), 'actions.failed')}
                  />
                ),
              },
            ],
          },
          {
            id: 'upload',
            title: t('quality.title'),
            items: options.map((quality) => ({
              id: quality,
              title: t('quality.' + quality),
              supporting: quality === 'original' && !plus.value ? 'Allo Plus' : undefined,
              role: 'radio',
              checked: selected === quality,
              disabled: busy || plus.pending || level.pending,
              onPress: () =>
                void run(async () => {
                  if (quality === 'original' && !plus.value) {
                    router.push('/plus');
                    return;
                  }
                  await writeQuality(account, quality);
                  level.refresh();
                }, 'actions.failed'),
            })),
          },
        ]}
      />
      {level.failed ? (
        <Failure message="allo.chatSettings.loadFailed" retry={level.refresh} />
      ) : null}
    </>
  );
}
export function Plus() {
  const { t } = useTranslation();
  const { user } = useOxy();
  const account = useAlloAccount(user?.id ?? '');
  const answer = useRead(user ? 'plus' : null, () => entitled(account));
  return (
    <>
      <Notice message="plus.subtitle" />
      <List
        loading={answer.pending}
        scrollable
        items={[
          { id: 'chats', title: t('plus.benefits.chats') },
          {
            id: 'original',
            title: t('plus.benefits.original'),
            supporting: t('plus.benefits.originalDescription'),
          },
        ]}
        footer={
          !user ? (
            <OxySignInButton />
          ) : answer.failed ? (
            <Failure message="actions.failed" retry={answer.refresh} />
          ) : answer.value ? (
            <Button appearance="plain" onPress={() => router.push('/settings/chats')}>
              {t('quality.title')}
            </Button>
          ) : (
            <Notice message="quality.soon" />
          )
        }
      />
    </>
  );
}
