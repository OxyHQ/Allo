import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { AlertDialog } from '@oxy.so/bloom/alert-dialog';
import { supportsCall } from '@/lib/calls/history';
import { groupTitle } from '@/lib/chat/mailbox';
import { usePeople } from '@/lib/people/usePeople';
import { useChats } from '../Session';
import { useCalls } from './CallActions';

/** A shared link offers a call on this account's existing conversation only. */
export function CallRequest({ id, mode }: { id: string; mode: 'voice' | 'video' }) {
  const { t } = useTranslation();
  const { chat, state } = useChats();
  const { start } = useCalls();
  const router = useRouter();
  const row = state.conversations.find((item) => item.id === id);
  const people = usePeople(row ? (row.group ? row.members : [row.peer]) : []);
  if (
    !start ||
    !chat ||
    state.phase !== 'ready' ||
    !state.connected ||
    !supportsCall(row, chat.accountId)
  ) {
    return null;
  }
  const name = row.group
    ? groupTitle(row, chat.accountId, people.name, t('allo.group.untitled'))
    : people.name(row.peer);
  const dismiss = () => router.replace({ pathname: '/c/[id]', params: { id } });
  return (
    <AlertDialog
      open
      title={t(mode === 'video' ? 'allo.profile.callVideo' : 'allo.profile.callAudio', { name })}
      confirmLabel={t(mode === 'video' ? 'calls.video' : 'calls.voice')}
      cancelLabel={t('actions.cancel')}
      defaultAction="cancel"
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
      onConfirm={() => start(id, mode)}
    />
  );
}
