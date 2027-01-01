import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { Button } from '@oxy.so/bloom/button';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { RiPhoneLine } from '@oxy.so/bloom/icons/RiPhoneLine';
import { RiVideoOnLine } from '@oxy.so/bloom/icons/RiVideoOnLine';
import { Gate, useChats } from '@/components/Session';
import { Page } from '@/components/State';
import { useCalls } from '@/components/calls/Calls';
import { callLabel } from '@/lib/calls/log';
import { usePeople } from '@/lib/people/usePeople';
import { chatPath } from '@/lib/links';

function RecentCalls() {
  const { t, i18n } = useTranslation();
  const { chat, state } = useChats();
  const calls = useCalls();
  const rooms = new Map(
    state.conversations
      .filter((room) => !room.channelId && !room.request)
      .map((room) => [room.id, room]),
  );
  const history = state.messages
    .filter((item) => item.call && rooms.has(item.conversationId))
    .reverse();
  const people = usePeople(history.map((item) => rooms.get(item.conversationId)?.peer ?? ''));
  const seen = new Set<string>();
  const items: ListEntry[] = [];
  for (const item of history) {
    const room = rooms.get(item.conversationId);
    const log = item.call;
    if (!room || !log) continue;
    const key = room.id + '/' + log.callId;
    if (seen.has(key)) continue;
    seen.add(key);
    const name = room.group ? room.name || t('allo.group.untitled') : people.name(room.peer);
    const date = new Date(item.at).toLocaleString(i18n.language, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    items.push({
      id: item.id,
      title: name,
      supporting: [callLabel(t, item, chat?.accountId ?? ''), date].join(' · '),
      onPress: () => router.push(chatPath(room.id)),
      trailing:
        room.groupId && !room.peerLeft ? (
          <Button
            appearance="plain"
            icon={log.mode === 'video' ? RiVideoOnLine : RiPhoneLine}
            accessibilityLabel={t('calls.callBack', { name })}
            disabled={!calls.start || !state.connected}
            onPress={() => calls.start?.(room.id, log.mode)}
          />
        ) : undefined,
    });
  }
  return (
    <List
      scrollable
      style={{ flex: 1 }}
      items={items}
      empty={<EmptyState title={t('calls.empty')} description={t('calls.cannotRingClosed')} />}
    />
  );
}

export default function CallsHistory() {
  const { t } = useTranslation();
  return (
    <Page title={t('calls.title')}>
      <Gate>
        <RecentCalls />
      </Gate>
    </Page>
  );
}
