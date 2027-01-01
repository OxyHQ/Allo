import { useEffect, useRef, useState } from 'react';
import { AppState, View } from 'react-native';
import { RiDownloadLine } from '@oxy.so/bloom/icons/RiDownloadLine';
import { RiCloseLine } from '@oxy.so/bloom/icons/RiCloseLine';
import { RiPlayFill } from '@oxy.so/bloom/icons/RiPlayFill';
import { RiImageLine } from '@oxy.so/bloom/icons/RiImageLine';
import { createPreview } from '@/lib/files/preview';
import { medium, type Preview } from '@/lib/files/media';
import { PreviewContent } from './Media';
import { useTranslation } from 'react-i18next';
import { getDocumentAsync, type DocumentPickerAsset } from 'expo-document-picker';
import { randomUUID } from 'expo-crypto';
import { Button } from '@oxy.so/bloom/button';
import { RiAttachmentLine } from '@oxy.so/bloom/icons/RiAttachmentLine';
import { useTask } from '@/lib/requests';
import { sendEncrypted, downloadEncrypted } from '@/lib/files/assets';
import { saveLocal, releaseLocal } from '@/lib/files/transfer';
import { prepare } from '@/lib/files/pick';
import { assertCurrent, entitled, encoding, readQuality } from '@/lib/files/quality';
import type { AlloChat } from '@/lib/chat/chat';
import type { Attachment } from '@/lib/chat/record';
import { Notice } from './State';

export function AttachmentLink({ file, chat }: { file: Attachment; chat: AlloChat }) {
  const { t } = useTranslation();
  const { busy, error, run } = useTask();
  const [preview, show] = useState<Preview>();
  const held = useRef<Preview>(undefined);
  const ticket = useRef(0);
  const format = medium(file.mime);
  const name = file.name || t('allo.attachment.file');
  function close() {
    ticket.current++;
    held.current?.dispose();
    held.current = undefined;
    show(undefined);
  }
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') close();
    });
    return () => {
      listener.remove();
      ticket.current++;
      held.current?.dispose();
      held.current = undefined;
    };
  }, [chat, file.id]);
  function open(save: boolean) {
    void run(async () => {
      const attempt = ++ticket.current;
      const encrypted = await downloadEncrypted(chat.accountId, file);
      if (attempt !== ticket.current) return;
      const bytes = await chat.openFile(file, encrypted);
      try {
        if (attempt !== ticket.current) return;
        assertCurrent(chat.accountId);
        if (save || !format) return await saveLocal(bytes, name);
        const next = await createPreview(format, bytes);
        try {
          if (attempt !== ticket.current) return;
          assertCurrent(chat.accountId);
          held.current = next;
          show(next);
        } finally {
          if (held.current !== next) next.dispose();
        }
      } finally {
        bytes.fill(0);
      }
    }, 'allo.attachment.notOpened');
  }
  return (
    <View className="gap-1 items-center">
      {preview && format ? <PreviewContent uri={preview.uri} format={format} name={name} /> : null}
      <View className="flex-row items-center">
        {preview ? (
          <Button
            appearance="plain"
            icon={RiCloseLine}
            accessibilityLabel={t('allo.attachment.close')}
            onPress={close}
          />
        ) : (
          <Button
            appearance="subtle"
            style={{ flexShrink: 1 }}
            icon={!format ? RiAttachmentLine : format.kind === 'image' ? RiImageLine : RiPlayFill}
            disabled={busy}
            accessibilityLabel={t(format ? 'allo.attachment.preview' : 'allo.attachment.saveFile', {
              name,
            })}
            onPress={() => open(false)}
          >
            {name}
          </Button>
        )}
        {format ? (
          <Button
            appearance="plain"
            icon={RiDownloadLine}
            disabled={busy}
            accessibilityLabel={t('allo.attachment.saveFile', { name })}
            onPress={() => open(true)}
          />
        ) : null}
      </View>
      <Notice message={error} />
    </View>
  );
}

type Pick = { id: string; name: string; asset: DocumentPickerAsset };
export function useAttachments(chat: AlloChat | null, target?: string) {
  const [items, set] = useState<Pick[]>([]);
  const held = useRef<Pick[]>([]);
  const live = useRef(true);
  const { busy, error, run, setError } = useTask();
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      for (const item of held.current) releaseLocal(item.asset.uri);
    };
  }, []);
  function update(next: Pick[]) {
    held.current = next;
    set(next);
  }
  function pick() {
    void run(async () => {
      const result = await getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
        base64: false,
      });
      if (result.canceled) return;
      if (!live.current || items.length + result.assets.length > 10) {
        for (const asset of result.assets) releaseLocal(asset.uri);
        setError('allo.attachment.limit');
        return;
      }
      update([
        ...items,
        ...result.assets.map((asset) => ({ id: randomUUID(), asset, name: asset.name })),
      ]);
    }, 'allo.attachment.notOpened');
  }
  function remove(id: string) {
    const removed = held.current.find((item) => item.id === id);
    if (removed) releaseLocal(removed.asset.uri);
    update(held.current.filter((item) => item.id !== id));
  }
  async function send(caption: string) {
    if (!chat || !target) throw new Error('missing_device');
    const account = chat.accountId;
    const quality = await readQuality(account).catch(() => 'hd' as const);
    const plus = quality === 'original' && (await entitled(account).catch(() => false));
    let first = true;
    for (const item of items) {
      if (!live.current) throw new Error('chat_closed');
      assertCurrent(account);
      const file = await prepare(item.asset, encoding(quality, plus));
      assertCurrent(account);
      await chat.attachment(target, file, first ? caption : '', (bytes) =>
        sendEncrypted(account, bytes),
      );
      first = false;
      remove(item.id);
    }
  }
  return { items, pick, remove, send, busy, error };
}
