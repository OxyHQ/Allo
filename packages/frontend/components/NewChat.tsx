import { useAlloHost } from '../lib/host';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ChatSearchField } from '@oxy.so/bloom/chat-list';
import { ChatComposer } from '@oxy.so/bloom/chat-composer';
import { SelectedChipsRow } from '@oxy.so/bloom/chat-people';
import { List, type ListEntry } from '@oxy.so/bloom/list';
import { TextField, TextFieldInput } from '@oxy.so/bloom/text-field';
import { Button } from '@oxy.so/bloom/button';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { RiGroupLine } from '@oxy.so/bloom/icons/RiGroupLine';
import { conversationTarget } from '@/lib/links';
import { usePeople, useSearchPeople } from '@/lib/people/usePeople';
import type { SearchedUser } from '@/lib/people/directorySearch';
import { useTask } from '@/lib/requests';
import { useChats } from './Session';
import { Failure, Page, Notice } from './State';

const none: string[] = [];
function person(user: SearchedUser) {
  return {
    id: user.id,
    name: user.displayName,
    avatar: user.avatar,
    subtitle: user.handle ? '@' + user.handle : undefined,
  };
}
interface Props {
  share?: boolean;
  initial?: string;
  to?: string[];
  add?: { members: string[]; save: (ids: string[]) => Promise<void>; close: () => void };
}
export function NewChat({ share, initial = '', to = none, add }: Props) {
  const { t } = useTranslation();
  const { navigate, home } = useAlloHost();
  const { chat, state } = useChats();
  const visible = useScreenVisible();
  const owner = useRef<object | null>(null);
  useLayoutEffect(() => {
    if (!chat || !visible) return;
    owner.current = {};
    return () => {
      owner.current = null;
    };
  }, [chat, visible]);
  const [query, search] = useState('');
  const [text, edit] = useState(initial);
  const [group, makeGroup] = useState(false);
  const [name, rename] = useState('');
  const [picked, choose] = useState<SearchedUser[]>([]);
  const [loaded, setLoaded] = useState(!to.length);
  const { run, busy, error, setError } = useTask();
  const linked = usePeople(to);
  const result = useSearchPeople(query);
  const recent = state.conversations
    .filter((c) => c.peer && !c.request)
    .map((c) => c.peer)
    .slice(0, 30);
  const people = usePeople(recent);

  useEffect(() => {
    if (loaded || linked.pending) return;
    const found = to.flatMap((id) => linked.value?.get(id) ?? []);
    if (found.length !== to.length) setError('allo.send.someoneMissing');
    choose(found);
    setLoaded(true);
  }, [loaded, linked.pending, linked.value, to, setError]);

  const multiple = share || group || add;
  function remove(id: string) {
    choose((previous) => previous.filter((user) => user.id !== id));
  }
  function pick(user: SearchedUser) {
    if (!multiple) return navigate(conversationTarget(user.id), 'replace');
    if (picked.some((row) => row.id === user.id)) return remove(user.id);
    if (picked.length >= 20) return;
    choose((previous) => [...previous, user]);
    search('');
  }
  function submit() {
    const page = owner.current;
    if (!page || !chat || !picked.length || !loaded) return;
    if (share && text.trim().length > 65536) return setError('allo.send.tooLong');
    void run(
      async () => {
        const ids = picked.map((row) => row.id);
        if (add) return add.save(ids);
        if (group) {
          const row = await chat.createGroup(ids, name.trim());
          if (page === owner.current) navigate(conversationTarget(row.id), 'replace');
          return;
        }
        let id = '';
        for (const peer of ids) {
          id = await chat.send(text.trim(), peer);
          // A later recipient may decline. Retrying must never duplicate a delivery.
          remove(peer);
        }
        if (page !== owner.current) return;
        if (ids.length === 1) navigate(conversationTarget(id), 'replace');
        else home();
      },
      group ? 'allo.group.createFailed' : add ? 'allo.group.addFailed' : 'allo.send.notSent',
    );
  }

  const users = query.trim()
    ? (result.value ?? [])
    : recent.flatMap((id) => people.value?.get(id) ?? []);
  const items: ListEntry[] = users
    .filter((user) => !add?.members.includes(user.id))
    .map((user) => ({
      id: user.id,
      person: person(user),
      onPress: () => pick(user),
      disabled: busy || !loaded,
      ...(multiple
        ? { checked: picked.some((row) => row.id === user.id), role: 'checkbox' as const }
        : {}),
    }));
  const title = share
    ? 'share.title'
    : add
      ? 'allo.group.addMembers'
      : group
        ? 'allo.group.new'
        : 'allo.inbox.newMessage';
  const empty = query.trim()
    ? 'allo.send.noResults'
    : group
      ? 'allo.inbox.groupMinimum'
      : 'allo.send.nobody';
  return (
    <Page
      title={t(title)}
      onBack={
        add?.close ??
        (group
          ? () => {
              makeGroup(false);
              choose([]);
            }
          : home)
      }
    >
      <View className="gap-3 px-4 py-2">
        {!multiple ? (
          <Button appearance="subtle" icon={RiGroupLine} onPress={() => makeGroup(true)}>
            {t('allo.group.new')}
          </Button>
        ) : null}
        {group ? (
          <TextField>
            <TextFieldInput
              label={t('allo.group.name')}
              value={name}
              onValueChange={rename}
              placeholder={t('allo.group.namePlaceholder')}
              maxLength={100}
              accessibilityLabel={t('allo.group.name')}
            />
          </TextField>
        ) : null}
        <ChatSearchField
          value={query}
          onChangeText={search}
          placeholder={t('allo.inbox.findContact')}
          accessibilityLabel={t('allo.inbox.findContact')}
          autoFocus
        />
        {picked.length ? (
          <SelectedChipsRow people={picked.map(person)} onRemove={busy ? undefined : remove} />
        ) : null}
      </View>
      <Notice message={error} />
      <List
        items={items}
        loading={!loaded || result.pending || (!query && people.pending)}
        scrollable
        style={{ flex: 1 }}
        empty={
          result.failed ? (
            <Failure message="allo.send.failed" retry={result.refresh} />
          ) : (
            <EmptyState title={t(empty)} />
          )
        }
      />
      {share ? (
        <ChatComposer
          value={text}
          onValueChange={edit}
          placeholder={t('allo.send.message')}
          onSend={submit}
          disabled={busy}
          canSend={Boolean(picked.length && text.trim() && loaded)}
          labels={{ send: t(picked.length > 1 ? 'allo.send.sendSeparately' : 'allo.send.send') }}
        />
      ) : null}
      {group || add ? (
        <View className="p-4">
          <Button disabled={busy || picked.length < (group ? 2 : 1)} onPress={submit}>
            {t(group ? 'allo.group.create' : 'allo.group.add')}
          </Button>
        </View>
      ) : null}
    </Page>
  );
}
