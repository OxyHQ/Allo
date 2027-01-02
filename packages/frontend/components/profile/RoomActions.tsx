import { useAlloHost } from '../../lib/host';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { GroupedSection, GroupedSectionItem } from '@oxy.so/bloom/grouped-section';
import { RiArchiveLine } from '@oxy.so/bloom/icons/RiArchiveLine';
import { RiDeleteBin6Line } from '@oxy.so/bloom/icons/RiDeleteBin6Line';
import { RiForbidLine } from '@oxy.so/bloom/icons/RiForbidLine';
import { RiInbox2Line } from '@oxy.so/bloom/icons/RiInbox2Line';
import { RiMailLine } from '@oxy.so/bloom/icons/RiMailLine';
import { confirm } from '@oxy.so/bloom/surfaces';
import { useTheme } from '@oxy.so/bloom/theme';
import type { Conversation } from '@/lib/chat/record';
import { accountRequest, useAlloAccount, useTask } from '../../lib/requests';
import { useMailbox } from '../Mailbox';
import { useChats } from '../Session';
import { Notice } from '../State';

export function RoomActions({ row, title }: { row: Conversation; title: string }) {
  const { t } = useTranslation();
  const { home } = useAlloHost();
  const { chat } = useChats();
  const account = useAlloAccount(chat?.accountId ?? '');
  const { folders, update } = useMailbox();
  const { colors } = useTheme();
  const { busy, error, run } = useTask();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  if (!chat || row.channelId) return null;
  const archived = folders.archived.includes(row.id);
  const glyph = { width: 20, height: 20, fill: colors.textSecondary };
  const current = () =>
    live.current &&
    chat
      .getSnapshot()
      .conversations.some(
        (room) =>
          room.id === row.id &&
          room.peer === row.peer &&
          room.groupId === row.groupId &&
          room.request === row.request,
      );
  const finish = () => {
    if (live.current) home();
  };
  const remove = async () => {
    if (!current()) return;
    await chat.leave(row.id);
    update({ type: 'remove', id: row.id });
    finish();
  };
  const leave = () =>
    void run(async () => {
      if (
        await confirm({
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
        })
      )
        await remove();
    }, 'allo.requests.failed');
  const block = () =>
    void run(async () => {
      if (
        !(await confirm({
          title: t('allo.requests.blockTitle', { name: title }),
          description: t('allo.requests.blockMessage'),
          confirmLabel: t('allo.requests.block'),
          destructive: true,
        })) ||
        !current()
      )
        return;
      await accountRequest(account, '/api/profile/blocks', 'POST', { blockedId: row.peer });
      if (row.request) await remove();
      else finish();
    }, 'allo.requests.failed');
  return (
    <>
      <Notice message={error} />
      {!row.request ? (
        <GroupedSection variant="filled">
          <GroupedSectionItem
            title={t(archived ? 'allo.inbox.unarchive' : 'allo.inbox.archive')}
            icon={archived ? <RiInbox2Line {...glyph} /> : <RiArchiveLine {...glyph} />}
            disabled={busy}
            showChevron={false}
            onPress={() => {
              if (update({ type: 'archive', id: row.id })) home();
            }}
          />
          <GroupedSectionItem
            title={t('allo.inbox.markUnread')}
            icon={<RiMailLine {...glyph} />}
            disabled={busy}
            showChevron={false}
            onPress={() =>
              void run(async () => {
                await chat.markRead(row.id, true);
                finish();
              }, 'actions.failed')
            }
          />
        </GroupedSection>
      ) : null}
      <GroupedSection variant="filled">
        {!row.group && row.peer !== chat.accountId ? (
          <GroupedSectionItem
            title={t('allo.requests.block')}
            icon={<RiForbidLine {...glyph} />}
            disabled={busy}
            destructive
            showChevron={false}
            onPress={block}
          />
        ) : null}
        {row.groupId ? (
          <GroupedSectionItem
            title={t(row.group ? 'allo.group.leave' : 'allo.inbox.remove')}
            icon={<RiDeleteBin6Line {...glyph} />}
            disabled={busy}
            destructive
            showChevron={false}
            onPress={leave}
          />
        ) : null}
      </GroupedSection>
    </>
  );
}
