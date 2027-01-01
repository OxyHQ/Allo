import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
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
  function open() {
    void run(async () => {
      const encrypted = await downloadEncrypted(chat.accountId, file);
      const bytes = await chat.openFile(file, encrypted);
      assertCurrent(chat.accountId);
      await saveLocal(bytes, file.name);
    }, 'allo.attachment.notOpened');
  }
  return (
    <View>
      <Button
        appearance="subtle"
        icon={RiAttachmentLine}
        disabled={busy}
        accessibilityLabel={t('allo.attachment.saveFile')}
        onPress={open}
      >
        {file.name || t('allo.attachment.file')}
      </Button>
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
