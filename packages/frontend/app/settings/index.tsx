import { useAlloHost } from '../../lib/host';
import { router, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useOxy } from '@oxy.so/services/ui/client';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { Invitation } from '@/components/Session';
import { Page } from '@/components/State';
import { General, Privacy, Blocked, Devices, ChatSettings, Plus } from '@/components/Preferences';

export default function Settings() {
  const { t } = useTranslation();
  const { home } = useAlloHost();
  const { user, isAuthResolved, isPrivateApiPending } = useOxy();
  const { page } = useLocalSearchParams<{ page?: string }>();
  const pages = [
    { id: 'general', name: t('settings.general.title'), body: <General /> },
    { id: 'chats', name: t('settings.chats.title'), body: <ChatSettings /> },
    { id: 'privacy', name: t('settings.privacy.title'), body: <Privacy /> },
    { id: 'blocked', name: t('settings.privacy.blocked'), body: <Blocked /> },
    { id: 'devices', name: t('settings.devices.title'), body: <Devices /> },
    { id: 'plus', name: 'Allo Plus', body: <Plus /> },
  ];
  const active = pages.find((item) => item.id === page);
  const items: ListEntry[] = pages
    .filter((item) => item.id !== 'blocked')
    .map((item) => ({
      id: item.id,
      title: item.name,
      onPress: () => router.push({ pathname: '/settings/[page]', params: { page: item.id } }),
      supporting:
        item.id === 'general'
          ? user?.name?.displayName || user?.username
          : item.id === 'plus'
            ? t('settings.plus.description')
            : undefined,
    }));
  return (
    <Page
      title={active?.name ?? t('settings.title')}
      onBack={
        active ? () => router.replace(page === 'blocked' ? '/settings/privacy' : '/settings') : home
      }
    >
      {!isAuthResolved || isPrivateApiPending ? (
        <List loading />
      ) : !user ? (
        <Invitation />
      ) : (
        (active?.body ?? <List scrollable items={items} />)
      )}
    </Page>
  );
}
