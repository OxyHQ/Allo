import { router, useLocalSearchParams } from 'expo-router';
import { List } from '@oxy.so/bloom/list';
import { useTranslation } from 'react-i18next';
import { Gate, useChats } from '@/components/Session';
import { Page, Failure } from '@/components/State';
import { useEffect } from 'react';
import { accountRequest, useAlloAccount, useRead } from '../../../lib/requests';
import { validId, chatPath } from '@/lib/links';
import { HOMIIO_URL } from '@/config';

interface Team {
  operation: { id: string; targetAccountIds: string[]; finalized?: boolean };
  capability: string;
  teamReference: string;
}
function TeamChat() {
  const { t } = useTranslation();
  const { source, ref } = useLocalSearchParams<{ source: string; ref: string }>();
  const { chat } = useChats();
  const account = useAlloAccount(chat?.accountId ?? '');
  const answer = useRead(chat ? 'team:' + source + ':' + ref : null, async () => {
    if (!chat || source !== 'homiio' || !validId(ref)) throw new Error('team_unavailable');
    const response = await accountRequest<Team | { data: Team }>(
      account,
      '/api/evictions/' + encodeURIComponent(ref) + '/team-chat/operations',
      'POST',
      { action: 'open' },
      HOMIIO_URL,
    );
    const { operation, capability, teamReference } = 'data' in response ? response.data : response;
    if (
      !operation?.id ||
      !capability ||
      !teamReference ||
      !operation.targetAccountIds.includes(chat.accountId)
    )
      throw new Error('team_unavailable');
    return chat.team(
      { ...operation, capability, teamReference, finalized: Boolean(operation.finalized) },
      t('team.title'),
      async () => {
        await accountRequest(
          account,
          '/api/team-chat/finalize',
          'POST',
          { operationId: operation.id },
          HOMIIO_URL,
        );
      },
    );
  });
  useEffect(() => {
    if (answer.value) router.replace(chatPath(answer.value));
  }, [answer.value]);
  return (
    <Page title={t('team.title')}>
      {answer.failed ? <Failure message="team.failed" retry={answer.refresh} /> : <List loading />}
    </Page>
  );
}
export default function TeamRoute() {
  return (
    <Gate>
      <TeamChat />
    </Gate>
  );
}
