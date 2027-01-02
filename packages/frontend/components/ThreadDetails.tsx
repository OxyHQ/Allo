import { useAlloHost } from '../lib/host';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { setStringAsync } from 'expo-clipboard';
import { useTranslation } from 'react-i18next';
import { Breadcrumb, BreadcrumbItem } from '@oxy.so/bloom/breadcrumb';
import { Button } from '@oxy.so/bloom/button';
import { GroupedSection, GroupedSectionItem } from '@oxy.so/bloom/grouped-section';
import { RiArrowLeftSLine } from '@oxy.so/bloom/icons/RiArrowLeftSLine';
import { RiFileCopyLine } from '@oxy.so/bloom/icons/RiFileCopyLine';
import { RiVolumeMuteLine } from '@oxy.so/bloom/icons/RiVolumeMuteLine';
import { RiVolumeUpLine } from '@oxy.so/bloom/icons/RiVolumeUpLine';
import { useTheme } from '@oxy.so/bloom/theme';
import {
  groupsInCommon,
  otherMembers,
  profileFor,
  profileRoom,
  visitProfile,
  visibleTrail,
  type ProfileTarget,
} from '@/lib/chat/profile';
import type { Conversation } from '@/lib/chat/record';
import { groupTitle as groupName } from '@/lib/chat/mailbox';
import { conversationTarget } from '@/lib/links';
import { usePeople } from '@/lib/people/usePeople';
import { useTask } from '@/lib/requests';
import { useMailbox } from './Mailbox';
import { useChats } from './Session';
import { Notice } from './State';
import { ContactPanel, ContactPortrait } from './profile/ContactPanel';
import { GroupEditor } from './profile/GroupEditor';
import { ProfileMedia } from './profile/ProfileMedia';
import { RoomActions } from './profile/RoomActions';
import { useChatBack } from './useChatBack';

interface Props {
  row: Conversation;
  title: string;
  initialMember?: string;
  onMessage?: (id: string) => void;
  close: () => void;
}

export function ThreadDetails(props: Props) {
  const { chat } = useChats();
  if (!chat || props.row.channelId) return null;
  return (
    <Inspector
      key={JSON.stringify([chat.accountId, props.row.id, props.initialMember])}
      {...props}
      account={chat.accountId}
    />
  );
}

function Inspector({
  row,
  title,
  initialMember,
  close,
  onMessage,
  account,
}: Props & { account: string }) {
  const { t } = useTranslation();
  const { navigate } = useAlloHost();
  const { state } = useChats();
  const { colors } = useTheme();
  const { folders, failed, update } = useMailbox();
  const { run, error } = useTask();
  const [path, setPath] = useState<ProfileTarget[]>(() => {
    const first = [profileFor(row)];
    if (
      row.group &&
      !row.request &&
      initialMember &&
      initialMember !== account &&
      row.members.includes(initialMember)
    )
      return [...first, { kind: 'person', id: initialMember }];
    return first;
  });
  const [editing, edit] = useState<string>();
  const conversation = (target: ProfileTarget) => profileRoom(state.conversations, target);
  const trail = visibleTrail(state.conversations, row, path);
  const depth = trail.length;
  useEffect(() => {
    if (depth >= path.length) return;
    setPath(path.slice(0, depth));
    edit(undefined);
  }, [path, depth]);
  const target = trail[depth - 1];
  const room = depth === 1 ? row : conversation(target);
  const group = target.kind === 'group';
  const peer = group ? '' : target.id;
  const request = !!room?.request;
  const groups = !group && !request ? groupsInCommon(state.conversations, peer) : [];
  const members = group && room && !request ? otherMembers(room, account) : [];
  const people = usePeople([
    ...trail.filter((item) => item.kind === 'person').map((item) => item.id),
    ...(group && room && !request ? room.members : []),
    ...groups.flatMap((item) => otherMembers(item, account).slice(0, 4)),
  ]);
  const groupTitle = (entry?: Conversation) =>
    entry
      ? groupName(entry, account, people.name, t('allo.group.untitled'))
      : t('allo.group.untitled');
  const name =
    depth === 1
      ? title
      : group
        ? groupTitle(room)
        : people.person(peer)?.displayName || t('calls.someone');
  const handle = !group && people.person(peer)?.handle;
  const nested = depth > 1;
  const back = () => (nested ? setPath(path.slice(0, depth - 1)) : close());
  const visit = (next: ProfileTarget) => setPath(visitProfile(trail, next));
  const canEdit = room?.group && room.id === editing && !request;
  useChatBack(canEdit ? undefined : back);
  if (canEdit && room)
    return <GroupEditor key={room.id} room={room} people={people} close={() => edit(undefined)} />;
  const open = () => {
    const id = room?.id || peer;
    if (onMessage) return onMessage(id);
    close();
    navigate(conversationTarget(id));
  };
  const quiet = room && folders.quiet[room.id];
  const glyph = { width: 20, height: 20, fill: colors.textSecondary };
  const previous = (item: ProfileTarget, index: number) =>
    index === 0
      ? title
      : item.kind === 'group'
        ? groupTitle(conversation(item))
        : people.name(item.id);
  return (
    <ContactPanel
      key={JSON.stringify(target)}
      title={t('allo.inbox.information')}
      name={name}
      peer={peer}
      room={room}
      people={people}
      message={open}
      close={close}
      headerActions={
        nested ? (
          <Button
            appearance="plain"
            icon={RiArrowLeftSLine}
            onPress={back}
            accessibilityLabel={t('profileUI.backTo', {
              name: previous(path[depth - 2], depth - 2),
            })}
          />
        ) : undefined
      }
      identityAccessory={
        room?.group && !request ? (
          <Button appearance="plain" onPress={() => edit(room.id)}>
            {t(room.admins.includes(account) ? 'allo.inbox.editGroup' : 'allo.group.info')}
          </Button>
        ) : undefined
      }
    >
      <View className="gap-4">
        {nested ? (
          <Breadcrumb size="sm" overflow="collapse" accessibilityLabel={t('allo.inbox.chatInfo')}>
            {path.slice(0, depth - 1).map((item, index) => (
              <BreadcrumbItem
                key={item.kind + item.id}
                onPress={() => setPath(path.slice(0, index + 1))}
              >
                {previous(item, index)}
              </BreadcrumbItem>
            ))}
            <BreadcrumbItem current>{name}</BreadcrumbItem>
          </Breadcrumb>
        ) : null}
        <Notice message={error || (failed ? 'actions.failed' : '')} />
        {!request && (room || handle) ? (
          <GroupedSection variant="filled">
            {room ? (
              <GroupedSectionItem
                testID="allo-profile-sounds"
                icon={quiet ? <RiVolumeMuteLine {...glyph} /> : <RiVolumeUpLine {...glyph} />}
                title={t(quiet ? 'allo.profile.soundOn' : 'allo.profile.soundOff')}
                titleNumberOfLines={2}
                showChevron={false}
                onPress={() => update({ type: 'quiet', id: room.id })}
              />
            ) : null}
            {handle ? (
              <GroupedSectionItem
                testID="allo-profile-copy"
                icon={<RiFileCopyLine {...glyph} />}
                title={t('profileUI.copy', { handle: `@${handle}` })}
                showChevron={false}
                onPress={() =>
                  void run(async () => {
                    await setStringAsync(`@${handle}`);
                  }, 'actions.failed')
                }
              />
            ) : null}
          </GroupedSection>
        ) : null}
        {!request ? (
          <GroupedSection
            variant="filled"
            title={t(group ? 'allo.inbox.groupWithYou' : 'allo.inbox.sharedGroups')}
          >
            {members.map((id) => {
              const member = people.person(id);
              const label = member?.displayName || t('calls.someone');
              return (
                <GroupedSectionItem
                  key={id}
                  title={label}
                  icon={<ContactPortrait peer={id} name={label} people={people} size={40} />}
                  description={room?.admins.includes(id) ? t('allo.group.admin') : undefined}
                  onPress={member ? () => visit({ kind: 'person', id }) : undefined}
                  showChevron={!!member}
                />
              );
            })}
            {groups.map((item) => (
              <GroupedSectionItem
                key={item.id}
                title={groupTitle(item)}
                icon={
                  <ContactPortrait
                    room={item}
                    peer=""
                    name={groupTitle(item)}
                    people={people}
                    size={40}
                  />
                }
                onPress={() => visit(profileFor(item))}
              />
            ))}
            {!members.length && !groups.length ? (
              <GroupedSectionItem
                title={t(group ? 'allo.profile.noMembers' : 'allo.profile.noGroups')}
                showChevron={false}
              />
            ) : null}
          </GroupedSection>
        ) : null}
        <ProfileMedia room={room} />
        {room ? <RoomActions row={room} title={name} /> : null}
      </View>
    </ContactPanel>
  );
}
