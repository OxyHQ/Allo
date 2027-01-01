import { useLocalSearchParams, router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { List } from '@oxy.so/bloom/list';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import type { Channel } from '@allo/shared-types';
import { useRead } from '@/lib/requests';
import { useReader } from '@/lib/channels';
import { ChannelView } from '@/components/ChannelView';
import { Page } from '@/components/State';

export default function ChannelScreen() {
  const { handle, postId } = useLocalSearchParams<{ handle: string; postId?: string }>();
  const { t } = useTranslation();
  const reader = useReader();
  const key = String(handle ?? '')
    .toLowerCase()
    .replace(/^@/, '');
  const valid = /^[a-z0-9_]{3,32}$/.test(key);
  const detail = useRead(valid && !reader.pending ? 'channel:' + key : null, async () => {
    const { channel } = await reader.read<{ channel: Channel }>('/' + encodeURIComponent(key));
    return channel;
  });
  if (reader.pending || detail.pending) return <List loading />;
  if (!detail.value)
    return (
      <Page title={t('tabs.channels')} onBack={() => router.replace('/channels')}>
        <EmptyState
          title={t('allo.channels.notFound')}
          description={t('allo.channels.notFoundDesc')}
          action={valid ? { label: t('allo.send.retry'), onPress: detail.refresh } : undefined}
        />
      </Page>
    );
  return (
    <ChannelView
      key={detail.value.id}
      channel={detail.value}
      postId={postId}
      refresh={detail.refresh}
    />
  );
}
