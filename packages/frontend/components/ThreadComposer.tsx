import { useAlloHost } from '../lib/host';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentRef,
  type RefObject,
} from 'react';
import { Platform, type TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@oxy.so/bloom/typography';
import { Button } from '@oxy.so/bloom/button';
import { confirm } from '@oxy.so/bloom/surfaces';
import { ChatComposer, ComposerBanner } from '@oxy.so/bloom/chat-composer';
import { attachmentLimit, type ChatDraft, type Delivery } from '@/lib/chat/drafts';
import type { AlloChat } from '@/lib/chat/chat';
import type { Conversation } from '@/lib/chat/record';
import { excerpt, replyText } from '@/lib/chat/timeline';
import { rememberEmoji } from '@/lib/chat/emoji';
import { conversationTarget } from '@/lib/links';
import { assertCurrent, useAlloAccount } from '../lib/requests';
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
  const account = useAlloAccount(chat.accountId);
  const { navigate } = useAlloHost();
  const { recent } = useMailbox();
  const [error, setError] = useState('');
  const [emojis, show] = useState(false);
  const { text, items, quote, sending, batchSize, retry, failure } = useSyncExternalStore(
    draft.subscribe,
    draft.snapshot,
    draft.snapshot,
  );
  const visible = useRef<ChatDraft | undefined>(undefined);
  useLayoutEffect(() => {
    visible.current = active ? draft : undefined;
    return () => {
      visible.current = undefined;
    };
  }, [draft, active]);
  useEffect(() => draft.start(initial ?? ''), [draft, initial]);
  const locked = !active || sending || files.busy || Boolean(retry);
  const canSend = !locked && Boolean(text.trim() || items.length);
  const cancelReply = () => draft.edit({ quote: '' });
  useChatBack(active && quote && !emojis && !voice.active ? cancelReply : undefined);

  async function send(previous?: Delivery) {
    if (visible.current !== draft || files.busy || voice.active || row?.request || row?.channelId)
      return;
    const current = draft.snapshot();
    if (current.sending || current.retry !== previous) return;
    const payload = previous ?? current;
    if (!payload.text.trim() && !payload.items.length) return;
    if (replyText(payload.text, payload.quote).length > 65536) return setError('allo.send.tooLong');
    files.clearError();
    setError('');
    try {
      assertCurrent(account);
      // A click on the web send button can move focus to the button. Only
      // restore it during this gesture, never after the network completes.
      if (Platform.OS === 'web') input.current?.focus();
      let room: string | undefined;
      const sent = await draft.send(
        async (value) => {
          if (row?.groupId) await chat.reply(value, row.id);
          else room = await chat.send(value, peer);
        },
        files.upload(),
        previous,
      );
      if (!sent || visible.current !== draft) return;
      // The peer route also resolves an established chat. Replacing a focused
      // first conversation would remount its input and interrupt the next draft.
      if (room && !room.startsWith('pending:') && !draft.composing && !input.current?.isFocused()) {
        navigate(conversationTarget(room), 'replace');
      } else onSent();
    } catch {
      if (visible.current === draft && !draft.snapshot().failure)
        setError(payload.items.length ? 'allo.attachment.notSent' : 'allo.send.notSent');
    }
  }

  async function dismiss(previous: Delivery) {
    const label = t('actions.delete');
    if (await confirm({ title: label, confirmLabel: label, destructive: true })) {
      if (visible.current === draft) draft.dismissRetry(previous);
    }
  }

  return (
    <View className="px-3 pb-2 pt-1">
      <Notice message={error || failure || files.error || voice.error} />
      {retry ? (
        <ComposerBanner
          kind="note"
          title={[retry.items[0]?.name, excerpt(retry.text || retry.quote)]
            .filter(Boolean)
            .join(' · ')}
          trailing={
            <Button size="sm" appearance="plain" onPress={() => void send(retry)}>
              {t('allo.send.retry')}
            </Button>
          }
          onClose={() => void dismiss(retry)}
          closeLabel={t('actions.delete')}
        />
      ) : null}
      <ChatComposer
        inputRef={input}
        value={text}
        onValueChange={(value) => {
          setError('');
          files.clearError();
          draft.edit({ text: value });
        }}
        disabled={files.busy}
        placeholder={t(items.length && !sending ? 'allo.attachment.caption' : 'allo.send.message')}
        onSend={() => void send()}
        onEscape={quote ? cancelReply : undefined}
        replyPreview={
          quote ? (
            <ComposerBanner
              kind="reply"
              title={t('allo.inbox.replyHeading')}
              preview={quote}
              onClose={cancelReply}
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
        onMicPress={!locked && canRecord && row?.groupId && !items.length ? voice.start : undefined}
        onEmojiPress={() => show(true)}
        leading={
          row?.groupId ? (
            <AddAttachment
              key={`${chat.accountId}/${row.id}`}
              disabled={locked || items.length >= attachmentLimit}
              pick={files.pick}
              capture={canRecord && !voice.active ? files.capture : undefined}
            />
          ) : undefined
        }
        attachments={items}
        onRemoveAttachment={
          locked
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
