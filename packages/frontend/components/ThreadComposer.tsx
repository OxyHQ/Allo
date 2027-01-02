import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentRef,
  type RefObject,
} from 'react';
import { type TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { router } from 'expo-router';
import { Text } from '@oxy.so/bloom/typography';
import { ChatComposer, ComposerBanner } from '@oxy.so/bloom/chat-composer';
import { attachmentLimit, type ChatDraft } from '@/lib/chat/drafts';
import type { AlloChat } from '@/lib/chat/chat';
import type { Conversation } from '@/lib/chat/record';
import { replyText } from '@/lib/chat/timeline';
import { rememberEmoji } from '@/lib/chat/emoji';
import { chatPath } from '@/lib/links';
import { useTask } from '@/lib/requests';
import { assertCurrent } from '@/lib/files/quality';
import { AddAttachment, type useAttachments } from './Attachments';
import { useMailbox } from './Mailbox';
import { EmojiPanel } from './ChatTools';
import type { useVoiceMessage } from './VoiceMessage';
import { Notice } from './State';
import { useChatBack } from './useChatBack';

type Props = {
  chat: AlloChat;
  row?: Conversation;
  peer: string;
  initial?: string;
  input: RefObject<ComponentRef<typeof TextInput> | null>;
  draft: ChatDraft;
  files: ReturnType<typeof useAttachments>;
  voice: ReturnType<typeof useVoiceMessage>;
  canRecord: boolean;
  active: boolean;
  onSent: () => void;
};

export function ThreadComposer({
  chat,
  row,
  peer,
  initial,
  input,
  draft,
  voice,
  files,
  canRecord,
  active,
  onSent,
}: Props) {
  const { t } = useTranslation();
  const { recent } = useMailbox();
  const { busy, run, error, setError } = useTask();
  const [emojis, show] = useState(false);
  const { text, items, quote, sending, batchSize } = useSyncExternalStore(
    draft.subscribe,
    draft.snapshot,
    draft.snapshot,
  );
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => draft.start(initial ?? ''), [draft, initial]);
  const editing = busy || sending || files.busy;
  const canSend = Boolean(text.trim() || items.length);
  const cancelReply = () => draft.edit({ quote: '' });
  useChatBack(active && quote && !emojis && !voice.active && !editing ? cancelReply : undefined);

  const send = () => {
    if (!canSend || editing || voice.active || row?.request || row?.channelId) return;
    if (replyText(text, quote).length > 65536) return setError('allo.send.tooLong');
    files.clearError();
    void run(
      async () => {
        assertCurrent(chat.accountId);
        const sent = await draft.send(async (value) => {
          if (row?.groupId) await chat.reply(value, row.id);
          else {
            const room = await chat.send(value, peer);
            if (live.current && !room.startsWith('pending:')) router.replace(chatPath(room));
          }
        }, files.upload());
        if (live.current && sent) onSent();
      },
      items.length ? 'allo.attachment.notSent' : 'allo.send.notSent',
    );
  };

  return (
    <View className="px-3 pb-2 pt-1">
      <Notice message={error || files.error || voice.error} />
      <ChatComposer
        inputRef={input}
        value={text}
        onValueChange={(value) => {
          setError('');
          files.clearError();
          draft.edit({ text: value });
        }}
        disabled={editing}
        placeholder={t(items.length ? 'allo.attachment.caption' : 'allo.send.message')}
        onSend={send}
        onEscape={quote ? cancelReply : undefined}
        replyPreview={
          quote ? (
            <ComposerBanner
              kind="reply"
              title={t('allo.inbox.replyHeading')}
              preview={quote}
              onClose={editing ? undefined : cancelReply}
              closeLabel={t('allo.inbox.cancelReply')}
            />
          ) : undefined
        }
        banner={
          sending && batchSize && items.length > 0 ? (
            <Text variant="caption-1-regular" numberOfLines={1} accessibilityLiveRegion="polite">
              {[
                t('allo.attachment.sending'),
                batchSize > 1 ? `${batchSize - items.length + 1}/${batchSize}` : '',
                items[0].name,
              ]
                .filter(Boolean)
                .join(' ')}
            </Text>
          ) : undefined
        }
        recorder={voice.controls}
        onMicPress={canRecord && row?.groupId && !items.length ? voice.start : undefined}
        onEmojiPress={() => show(true)}
        leading={
          row?.groupId ? (
            <AddAttachment
              disabled={editing || items.length >= attachmentLimit}
              pick={files.pick}
            />
          ) : undefined
        }
        attachments={items}
        onRemoveAttachment={
          editing
            ? undefined
            : (id) => {
                files.clearError();
                setError('');
                draft.remove(id);
              }
        }
        canSend={canSend}
        labels={{
          input: t('allo.send.message'),
          mic: t('allo.voice.record'),
          send: t('allo.send.send'),
          attach: t('allo.inbox.attach'),
          emoji: t('chatUI.emoji'),
        }}
        testID="allo-composer"
      />
      {emojis ? (
        <EmojiPanel
          recent={recent}
          reaction={false}
          select={(glyph) => {
            rememberEmoji(recent, glyph);
            draft.edit({ text: draft.snapshot().text + glyph });
            show(false);
            input.current?.focus();
          }}
          close={() => show(false)}
        />
      ) : null}
    </View>
  );
}
