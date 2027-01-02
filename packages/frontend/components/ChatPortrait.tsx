import { Pressable, View } from 'react-native';
import { Avatar } from '@oxy.so/bloom/avatar';
import { AvatarGroup, type AvatarGroupItem } from '@oxy.so/bloom/avatar-group';
import { useTranslation } from 'react-i18next';
import { groupMarks } from '@/lib/chat/mailbox';
import type { Conversation } from '@/lib/chat/record';
import type { usePeople } from '@/lib/people/usePeople';
import { useMailbox } from './Mailbox';

type Props = {
  row: Conversation;
  account?: string;
  name: string;
  alt?: string;
  source?: string;
  size?: number;
  members?: AvatarGroupItem[];
  people?: ReturnType<typeof usePeople>;
  mark?: string;
  onPress?: () => void;
};

export function ChatPortrait({
  row,
  account,
  name,
  alt,
  source,
  size = 42,
  members,
  people,
  mark,
  onPress,
}: Props) {
  const { t } = useTranslation();
  const { folders } = useMailbox();
  const label = alt ?? (onPress ? `${t('allo.inbox.info')} · ${name}` : name);
  const symbol = row.group ? (mark ?? groupMarks[folders.marks[row.id]]) : undefined;
  if (row.group && !symbol) {
    const faces =
      members?.slice(0, 4) ??
      (people &&
        row.members
          .filter((member) => member !== account)
          .slice(0, 4)
          .map((id) => ({
            id,
            name: people.name(id),
            uri: people.person(id)?.avatar,
          })));
    if (faces && faces.length > 1) {
      const group = (
        <AvatarGroup
          size={size}
          layout="conversation"
          items={faces}
          showInitials
          accessibilityLabel={label}
        />
      );
      return onPress ? (
        <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}>
          <View pointerEvents="none" aria-hidden>
            {group}
          </View>
        </Pressable>
      ) : (
        group
      );
    }
  }
  return (
    <Avatar
      size={size}
      name={name}
      initials={symbol}
      source={row.group ? undefined : source}
      alt={label}
      onPress={onPress}
    />
  );
}
