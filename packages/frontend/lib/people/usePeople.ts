import { useOxy, useSupervision } from '@oxy.so/services/ui/client';
import { searchedUsersFrom, type SearchedUser } from './directorySearch';
import { useRead } from '../requests';
import { oxyServices } from '../oxy';
import { validId } from '../links';

function useScope() {
  const { user, canUsePrivateApi } = useOxy();
  const { value } = useSupervision();
  const restricted =
    user?.kind === 'personal' && (!value || Boolean(value.self && value.self.status !== 'ended'));
  return { restricted, account: canUsePrivateApi ? user?.id : undefined };
}
function profile(item: { accountId: string; username: string | null; displayName: string | null }) {
  return {
    id: item.accountId,
    displayName: item.displayName || item.username || item.accountId,
    handle: item.username ?? '',
  };
}
export function usePeople(ids: string[]) {
  const { restricted, account } = useScope();
  const accounts = Array.from(new Set(ids.filter(validId))).sort();
  const read = useRead(
    accounts.length && account ? JSON.stringify(['people', restricted, accounts]) : null,
    async () => {
      const people = new Map<string, SearchedUser>();
      for (let i = 0; i < accounts.length; i += 50) {
        if (!account || oxyServices.session.userId !== account) throw new Error('signed_out');
        const batch = accounts.slice(i, i + 50);
        const answer = restricted
          ? (await oxyServices.safety.people({ accountIds: batch })).items.map(profile)
          : searchedUsersFrom(await oxyServices.users.getMany(batch));
        for (const item of answer) if (batch.includes(item.id)) people.set(item.id, item);
      }
      return people;
    },
  );
  return {
    ...read,
    person: (id: string) => read.value?.get(id),
    name: (id: string) => read.value?.get(id)?.displayName || id,
  };
}
export function useSearchPeople(term: string) {
  const { restricted, account } = useScope();
  const query = term.trim().replace(/^@/, '').slice(0, 100);
  return useRead(
    query && account ? JSON.stringify(['search', restricted, query]) : null,
    async () => {
      if (!account || oxyServices.session.userId !== account) throw new Error('signed_out');
      const results = restricted
        ? (await oxyServices.safety.people({ query })).items.map(profile)
        : searchedUsersFrom((await oxyServices.users.search(query, { limit: 20 })).data);
      return results.filter((item) => validId(item.id) && item.id !== account);
    },
    220,
  );
}
