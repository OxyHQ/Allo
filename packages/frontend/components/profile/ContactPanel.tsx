import { type ReactNode, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Avatar } from '@oxy.so/bloom/avatar';
import { ChatInfoPanel, type ChatInfoAction } from '@oxy.so/bloom/chat-screen';
import { BloomImage } from '@oxy.so/bloom/image';
import { useTheme } from '@oxy.so/bloom/theme';
import { isImageUrl, useImageResolver } from '@oxy.so/bloom/image-resolver';
import { RiChat3Line } from '@oxy.so/bloom/icons/RiChat3Line';
import { RiImageLine } from '@oxy.so/bloom/icons/RiImageLine';
import { RiPhoneLine } from '@oxy.so/bloom/icons/RiPhoneLine';
import { RiStarFill } from '@oxy.so/bloom/icons/RiStarFill';
import { RiStarLine } from '@oxy.so/bloom/icons/RiStarLine';
import { RiVideoOnLine } from '@oxy.so/bloom/icons/RiVideoOnLine';
import {
  ZoomableMediaGallery,
  type ZoomableMediaGalleryHandle,
} from '@oxy.so/bloom/zoomable-media-gallery';
import { supportsCall } from '@/lib/calls/history';
import type { Conversation } from '@/lib/chat/record';
import type { usePeople } from '@/lib/people/usePeople';
import { useMailbox } from '../Mailbox';
import { ChatPortrait } from '../ChatPortrait';
import { useChats } from '../Session';
import { useCalls } from '../calls/CallActions';

type People = ReturnType<typeof usePeople>;

function usePhoto(ref?: string, variant = 'large') {
  const resolve = useImageResolver();
  return ref ? (isImageUrl(ref) ? ref : resolve?.(ref, variant)) : undefined;
}

/** Favorites keep the tall portrait from the call picker. A missing photo
 * or group uses the same identity as the corresponding thread. */
export function FavoritePortrait({
  room,
  name,
  people,
}: {
  room: Conversation;
  name: string;
  people: People;
}) {
  const { colors } = useTheme();
  const photo = usePhoto(room.group ? undefined : people.person(room.peer)?.avatar, 'medium');
  const [failed, setFailed] = useState<string>();
  return (
    <View
      style={{
        width: '100%',
        maxWidth: 100,
        aspectRatio: 0.72,
        overflow: 'hidden',
        borderRadius: 18,
        backgroundColor: colors.backgroundSecondary,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {photo && photo !== failed ? (
        <BloomImage
          key={photo}
          source={photo}
          recyclingKey={photo}
          cachePolicy="memory"
          alt=""
          accessible={false}
          style={StyleSheet.absoluteFill}
          onError={() => setFailed(photo)}
        />
      ) : (
        <ContactPortrait room={room} peer={room.peer} name={name} people={people} size={54} />
      )}
    </View>
  );
}

export function ContactPortrait({
  room,
  peer,
  name,
  people,
  size,
  enlarge,
}: {
  room?: Conversation;
  peer: string;
  name: string;
  people: People;
  size: number;
  enlarge?: () => void;
}) {
  const { t } = useTranslation();
  const { chat } = useChats();
  const source = room?.group ? undefined : people.person(peer)?.avatar;
  const portrait = {
    name,
    size,
    source,
    alt: enlarge ? t('profileUI.viewPhoto', { name }) : name,
    onPress: enlarge,
  };
  return room ? (
    <ChatPortrait row={room} account={chat?.accountId} people={people} {...portrait} />
  ) : (
    <Avatar {...portrait} variant={size > 72 ? 'medium' : 'thumb'} />
  );
}

type Props = {
  title: string;
  name: string;
  peer: string;
  room?: Conversation;
  people: People;
  close: () => void;
  message: () => void;
  headerActions?: ReactNode;
  identityAccessory?: ReactNode;
  children: ReactNode;
  callDetail?: boolean;
};

/** One contact identity for the thread inspector, a member and the call log. */
export function ContactPanel({
  title,
  name,
  peer,
  room,
  people,
  close,
  message,
  headerActions,
  identityAccessory,
  children,
  callDetail,
}: Props) {
  const { chat, state } = useChats();
  const { folders, update } = useMailbox();
  const { t } = useTranslation();
  const calls = useCalls();
  const handle = !room?.group && people.person(peer)?.handle;
  const photo = usePhoto(room?.group ? undefined : people.person(peer)?.avatar);
  const viewer = useRef<ZoomableMediaGalleryHandle>(null);
  const enlarge = photo
    ? () => viewer.current?.open([{ uri: photo, alt: name, shareUrl: null }], 0)
    : undefined;
  const actions: ChatInfoAction[] = [
    {
      key: 'message',
      icon: RiChat3Line,
      label: t('allo.inbox.message'),
      accessibilityLabel: t('allo.inbox.writeTo', { name }),
      disabled: !room && !people.person(peer),
      onPress: message,
    },
  ];
  if (chat && supportsCall(room, chat.accountId)) {
    const disabled = !calls.start || !state.connected;
    actions.push(
      {
        key: 'voice',
        icon: RiPhoneLine,
        label: t('allo.profile.audio'),
        disabled,
        accessibilityLabel: t('allo.profile.callAudio', { name }),
        onPress: () => calls.start?.(room.id, 'voice'),
      },
      {
        key: 'video',
        icon: RiVideoOnLine,
        label: t('allo.attachment.video'),
        disabled,
        accessibilityLabel: t('allo.profile.callVideo', { name }),
        onPress: () => calls.start?.(room.id, 'video'),
      },
    );
  }
  if (callDetail && enlarge) {
    actions.push({
      key: 'photo',
      icon: RiImageLine,
      label: t('allo.attachment.photo'),
      accessibilityLabel: t('profileUI.viewPhoto', { name }),
      onPress: enlarge,
    });
  } else if (!callDetail && room && !room.request && !room.channelId) {
    const favorite = folders.pinned.includes(room.id);
    actions.push({
      key: 'favorite',
      icon: favorite ? RiStarFill : RiStarLine,
      label: t('allo.inbox.favorite'),
      accessibilityLabel: t(favorite ? 'profileUI.removeFavorite' : 'profileUI.addFavorite', {
        name,
      }),
      onPress: () => update({ type: 'pin', id: room.id }),
    });
  }
  return (
    <ChatInfoPanel
      variant="screen"
      title={title}
      headerActions={headerActions}
      identityAccessory={identityAccessory}
      onClose={close}
      closeLabel={t(callDetail ? 'profileUI.closeDetails' : 'profileUI.closeInfo')}
      name={name}
      handle={handle ? `@${handle}` : undefined}
      avatar={
        <>
          <ContactPortrait
            room={room}
            peer={peer}
            name={name}
            people={people}
            size={callDetail ? 184 : 130}
            enlarge={enlarge}
          />
          {photo ? (
            <ZoomableMediaGallery
              ref={viewer}
              appearance="adaptive"
              cornerRadius="circle"
              labels={{ close: t('allo.inbox.closePhoto') }}
            />
          ) : null}
        </>
      }
      actions={actions}
      contentStyle={{ alignSelf: 'center', width: '100%', maxWidth: 540 }}
      settings={children}
      testID={callDetail ? 'call-details' : 'allo-profile'}
    />
  );
}
