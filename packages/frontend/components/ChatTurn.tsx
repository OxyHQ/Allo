import { memo, useLayoutEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Avatar } from '@oxy.so/bloom/avatar';
import {
  MessageBubble,
  DateSeparator,
  UnreadSeparator,
  BALLOON_GUTTER,
} from '@oxy.so/bloom/message-bubble';
import { MessageContextMenu, type MessageMenuItem } from '@oxy.so/bloom/chat-composer';
import { RiArrowGoBackLine } from '@oxy.so/bloom/icons/RiArrowGoBackLine';
import { RiFileCopyLine } from '@oxy.so/bloom/icons/RiFileCopyLine';
import { RiCheckboxCircleLine } from '@oxy.so/bloom/icons/RiCheckboxCircleLine';
import { RiShareForwardLine } from '@oxy.so/bloom/icons/RiShareForwardLine';
import { RiPushpinLine } from '@oxy.so/bloom/icons/RiPushpinLine';
import { RiUnpinLine } from '@oxy.so/bloom/icons/RiUnpinLine';
import { RiAttachmentLine } from '@oxy.so/bloom/icons/RiAttachmentLine';
import { RiDownloadLine } from '@oxy.so/bloom/icons/RiDownloadLine';
import { Text } from '@oxy.so/bloom/typography';
import { useTheme } from '@oxy.so/bloom/theme';
import { callLabel } from '@/lib/calls/log';
import type { AlloChat } from '@/lib/chat/chat';
import type { Attachment, Message } from '@/lib/chat/record';
import { turnText, type Turn, type TurnArrivals } from '@/lib/chat/timeline';
import { quickReactions } from '@/lib/chat/emoji';
import { isPhoto } from '@/lib/files/photos';
import { AttachmentLink } from './Attachments';
import { messageLinksRenderer } from './MessageLinks';

const portraitWidth = Platform.OS === 'web' ? 40 : 48;

interface Props {
  chat: AlloChat;
  turn: Turn;
  arrivals: TurnArrivals;
  author?: string;
  portrait?: string;
  stamp?: string;
  album: readonly Attachment[];
  width: number;
  unread: boolean;
  visible: boolean;
  selected: boolean;
  selecting: boolean;
  highlighted: boolean;
  menu: boolean;
  pinned: boolean;
  replies: boolean;
  writable: boolean;
  disabled: boolean;
  perform: (item: Message, action: string, emoji?: string) => void;
}

export const ChatTurn = memo(function ChatTurn({
  chat,
  turn,
  arrivals,
  author,
  portrait,
  stamp,
  album,
  width,
  unread,
  visible,
  selecting,
  selected,
  highlighted,
  menu,
  pinned,
  replies,
  writable,
  disabled,
  perform,
}: Props) {
  const { t } = useTranslation();
  const theme = useTheme();
  const { message, position, reactions } = turn;
  const [entering] = useState(() => arrivals.isNew(message));
  useLayoutEffect(() => {
    if (entering) arrivals.commit(message);
  }, [arrivals, entering, message]);

  const mine = message.sender === chat.accountId;
  const first = position === 'single' || position === 'first';
  const last = position === 'single' || position === 'last';
  const file = message.attachment;
  const photo = file && isPhoto(file);
  const { quote, body } = turnText(message.text, Boolean(file));
  const text = body || callLabel(t, message, chat.accountId);
  const available = !disabled && !selecting;
  const canReply = replies && available && Boolean(text || file?.name);
  const canReact = writable && available && !message.pending;
  const open = available ? () => perform(message, 'menu') : undefined;
  const reply = canReply ? () => perform(message, 'reply') : undefined;
  const react = canReact ? (emoji: string) => perform(message, 'react', emoji) : undefined;
  const options: MessageMenuItem[] = [];
  if (canReply)
    options.push({ id: 'reply', label: t('allo.thread.reply'), icon: RiArrowGoBackLine });
  if (body) options.push({ id: 'copy', label: t('chatUI.copy'), icon: RiFileCopyLine });
  if (photo && file.id && !message.pending) {
    options.push({
      id: 'download',
      label: t('allo.attachment.saveFile', { name: file.name || t('allo.attachment.photo') }),
      icon: RiDownloadLine,
    });
    if (writable)
      options.push({ id: 'attach', label: t('allo.inbox.reattach'), icon: RiAttachmentLine });
  }
  if (replies && !message.pending) {
    if (body && !file && !message.call)
      options.push({ id: 'forward', label: t('allo.inbox.forward'), icon: RiShareForwardLine });
    options.push({
      id: 'pin',
      label: t(pinned ? 'allo.inbox.unpinMessage' : 'allo.inbox.pinMessage'),
      icon: pinned ? RiUnpinLine : RiPushpinLine,
    });
  }
  options.push({
    id: 'select',
    label: t('allo.inbox.select'),
    icon: RiCheckboxCircleLine,
    separated: options.length > 0,
  });
  const inset = author ? portraitWidth : 0;
  const mediaWidth = Math.max(96, Math.min(288, width - 32 - BALLOON_GUTTER - inset));
  return (
    <View>
      {turn.stamp ? <DateSeparator label={turn.stamp} style={{ marginVertical: 12 }} /> : null}
      {unread ? <UnreadSeparator label={t('allo.thread.newMessages')} /> : null}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'flex-end',
          paddingTop: first ? 8 : 2,
          paddingBottom: 2,
        }}
      >
        {author ? (
          <View style={{ width: portraitWidth }}>
            {last ? (
              <Avatar
                size={portraitWidth - 8}
                source={portrait}
                name={author}
                alt={`${t('allo.inbox.viewContact')} · ${author}`}
                onPress={available ? () => perform(message, 'member') : undefined}
              />
            ) : null}
          </View>
        ) : null}
        <View style={{ flex: 1, minWidth: 0 }}>
          <MessageContextMenu
            trigger="manual"
            align={mine ? 'end' : 'start'}
            open={available && menu}
            onOpenChange={(next) => perform(message, next ? 'menu' : 'close')}
            items={options}
            label={
              author ? t('allo.inbox.actionsFor', { name: author }) : t('allo.inbox.messageActions')
            }
            onSelect={(action) => perform(message, action)}
            reactions={canReact ? quickReactions : false}
            selectedReaction={reactions.find((mark) => mark.mine)?.emoji}
            onSelectReaction={react}
            onMoreReactions={canReact ? () => perform(message, 'picker') : undefined}
          >
            <MessageBubble
              direction={mine ? 'outgoing' : 'incoming'}
              shape="balloon"
              position={position}
              entering={entering}
              maxWidth="100%"
              rowInsets={false}
              pending={message.pending}
              text={text}
              renderEntity={replies && available ? messageLinksRenderer(text) : undefined}
              selected={selecting ? selected : undefined}
              highlighted={highlighted}
              senderName={first ? author : undefined}
              senderColorSeed={message.sender}
              replyTo={
                quote ? { senderName: t('allo.inbox.replyHeading'), preview: quote } : undefined
              }
              onPress={selecting ? () => perform(message, 'select') : undefined}
              onLongPress={open}
              onContextMenu={open}
              onSwipeReply={reply}
              onDoublePress={react ? () => react('❤️') : undefined}
              reactions={reactions}
              onToggleReaction={react}
              onAddReaction={canReact ? open : undefined}
              mediaFit={photo ? 'bleed' : 'inset'}
              media={
                file ? (
                  <View pointerEvents={selecting ? 'none' : 'auto'} aria-hidden={selecting}>
                    <AttachmentLink
                      file={file}
                      outgoing={mine}
                      chat={chat}
                      album={album}
                      auto={replies && !message.pending ? visible : undefined}
                      maxWidth={mediaWidth}
                    />
                  </View>
                ) : undefined
              }
              testID={`allo-turn-${message.id}`}
            />
          </MessageContextMenu>
        </View>
      </View>
      {stamp && mine && !message.pending ? (
        <View className="items-end pt-1">
          <Text variant="caption-1-regular" style={{ color: theme.colors.textSecondary }}>
            {t('allo.inbox.sent')} · {stamp}
          </Text>
        </View>
      ) : null}
    </View>
  );
});
