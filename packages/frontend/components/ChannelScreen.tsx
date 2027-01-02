import { useAlloHost } from '../lib/host';
import { useTranslation } from 'react-i18next';
import { List } from '@oxy.so/bloom/list';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import type { Channel } from '@allo/shared-types';
import { useRead } from '@/lib/requests';
import { channelHandle } from '@/lib/links';
import { useReader } from '@/lib/channels';
import { ChannelView } from './ChannelView';
import { Page } from './State';

export function ChannelScreen({
  handle,
  postId,
  focused = true,
}: {
  handle: string;
  postId?: string;
  focused?: boolean;
}) {
  const { backToChannels } = useAlloHost();
  const { t } = useTranslation();
  const reader = useReader();
  const key = channelHandle(handle) ?? '';
  const detail = useRead(key && !reader.pending ? 'channel:' + key : null, async () => {
    const { channel } = await reader.read<{ channel: Channel }>('/' + encodeURIComponent(key));
    return channel;
  });
  if (reader.pending || detail.pending) return <List loading />;
  if (!detail.value)
    return (
      <Page title={t('tabs.channels')} onBack={backToChannels}>
        <EmptyState
          title={t('allo.channels.notFound')}
          description={t('allo.channels.notFoundDesc')}
          action={key ? { label: t('allo.send.retry'), onPress: detail.refresh } : undefined}
        />
      </Page>
    );
  return (
    <ChannelView
      key={detail.value.id}
      channel={detail.value}
      postId={postId}
      focused={focused}
      refresh={detail.refresh}
    />
  );
}
