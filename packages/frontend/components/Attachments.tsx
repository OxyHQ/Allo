import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform, View } from 'react-native';
import { RiDownloadLine } from '@oxy.so/bloom/icons/RiDownloadLine';
import { RiCloseLine } from '@oxy.so/bloom/icons/RiCloseLine';
import { FileMessage } from '@oxy.so/bloom/message-media';
import { formatBytes } from '@oxy.so/bloom/locale';
import { AttachmentMenu, ComposerIconButton } from '@oxy.so/bloom/chat-composer';
import { RiCameraLine } from '@oxy.so/bloom/icons/RiCameraLine';
import { RiImageLine } from '@oxy.so/bloom/icons/RiImageLine';
import { createPreview } from '@/lib/files/preview';
import { fileDetails, medium, type Preview } from '@/lib/files/media';
import { PreviewContent } from './Media';
import { useTranslation } from 'react-i18next';
import { getDocumentAsync, type DocumentPickerAsset } from 'expo-document-picker';
import { randomUUID } from 'expo-crypto';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { Button } from '@oxy.so/bloom/button';
import { RiAttachmentLine } from '@oxy.so/bloom/icons/RiAttachmentLine';
import {
  type AccountClient,
  assertCurrent,
  isCurrentAccount,
  useAlloAccount,
  useTask,
} from '../lib/requests';
import { sendEncrypted, downloadEncrypted } from '@/lib/files/assets';
import { saveLocal, releaseLocal } from '@/lib/files/transfer';
import { prepare } from '@/lib/files/pick';
import { entitled, encoding, readQuality } from '../lib/files/quality';
import type { AlloChat } from '@/lib/chat/chat';
import type { Attachment } from '@/lib/chat/record';
import { Notice } from './State';
import { PhotoTile } from './ConversationPhotos';
import { attachmentLimit, type ChatDraft, type PendingAttachment } from '@/lib/chat/drafts';
import { isPhoto } from '@/lib/files/photos';
import { previewable, safeName } from '@/lib/files/safe';
import { launchImageLibraryAsync } from 'expo-image-picker';
import type { AttachmentCameraPhoto } from '@oxy.so/bloom/chat-composer';
import { AttachmentPreview } from './AttachmentPreview';

type AttachmentProps = {
  file: Attachment;
  chat: AlloChat;
  outgoing?: boolean;
  compact?: boolean;
  album?: readonly Attachment[];
  auto?: boolean;
  maxWidth?: number;
};
export function AttachmentLink({
  chat,
  file,
  outgoing,
  compact,
  album,
  auto,
  maxWidth,
}: AttachmentProps) {
  if (isPhoto(file))
    return (
      <PhotoTile
        file={file}
        compact={compact}
        auto={auto}
        album={album}
        maxWidth={maxWidth ?? (compact ? 92 : undefined)}
      />
    );
  return (
    <DocumentLink
      key={JSON.stringify([chat.accountId, file.id])}
      file={file}
      chat={chat}
      outgoing={outgoing}
      maxWidth={maxWidth}
    />
  );
}

function DocumentLink({ file, chat, maxWidth, outgoing }: AttachmentProps) {
  const { t, i18n } = useTranslation();
  const account = useAlloAccount(chat.accountId);
  const { busy, error, run } = useTask();
  const [loaded, show] = useState<{ account: AccountClient; preview: Preview }>();
  const preview = loaded?.account === account ? loaded.preview : undefined;
  const held = useRef<Preview>(undefined);
  const ticket = useRef(0);
  const visible = useScreenVisible();
  const format = medium(file.mime);
  const name = file.name || t('allo.attachment.file');
  const { sizeBytes, clock, aspectRatio } = fileDetails(
    file,
    format?.kind === 'video' || format?.kind === 'audio',
  );
  const save = t('allo.attachment.saveFile', { name });
  const label = format ? t('allo.attachment.preview', { name }) : save;
  const size = sizeBytes ? formatBytes(sizeBytes, i18n.language) : undefined;
  const close = useCallback(() => {
    ticket.current++;
    held.current?.dispose();
    held.current = undefined;
    show(undefined);
  }, []);
  useEffect(() => {
    if (!visible || !isCurrentAccount(account)) {
      close();
      return;
    }
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') close();
    });
    return () => {
      listener.remove();
      ticket.current++;
      held.current?.dispose();
      held.current = undefined;
    };
  }, [visible, close, account]);
  function open(save: boolean) {
    void run(async () => {
      const attempt = ++ticket.current;
      const encrypted = await downloadEncrypted(account, file);
      if (attempt !== ticket.current) return;
      const bytes = await chat.openFile(file, encrypted);
      try {
        if (attempt !== ticket.current) return;
        assertCurrent(account);
        if (save || !format) return await saveLocal(bytes, name);
        const next = await createPreview(format, bytes);
        try {
          if (attempt !== ticket.current) return;
          assertCurrent(account);
          held.current = next;
          show({ account, preview: next });
        } finally {
          if (held.current !== next) next.dispose();
        }
      } finally {
        bytes.fill(0);
      }
    }, 'allo.attachment.notOpened');
  }
  return (
    <View className="gap-1">
      {preview && format ? (
        <View className="items-center">
          <PreviewContent
            uri={preview.uri}
            format={format}
            name={name}
            maxWidth={maxWidth}
            aspectRatio={aspectRatio}
          />
          <View className="flex-row items-center">
            <Button
              appearance="plain"
              icon={RiCloseLine}
              accessibilityLabel={t('allo.attachment.close')}
              onPress={close}
            />
            <Button
              appearance="plain"
              icon={RiDownloadLine}
              disabled={busy}
              accessibilityLabel={save}
              onPress={() => open(true)}
            />
          </View>
        </View>
      ) : (
        <FileMessage
          name={name}
          variant="compact"
          width={maxWidth ? Math.max(80, maxWidth - 28) : undefined}
          tone={outgoing ? 'outgoing' : 'incoming'}
          mimeType={file.mime}
          sizeLabel={size}
          typeLabel={clock ? '' : undefined}
          metaLabel={clock}
          accessibilityLabel={[label, size, clock].filter(Boolean).join(' · ')}
          onPress={busy ? undefined : () => open(false)}
          onDownload={format && !busy ? () => open(true) : undefined}
          downloadLabel={save}
          transfer={busy ? 'downloading' : 'idle'}
        />
      )}
      <Notice message={error} />
    </View>
  );
}

function pickedFile(asset: DocumentPickerAsset): PendingAttachment {
  const source =
    previewable(asset.mimeType ?? '') && /^(?:file|blob|data):/.test(asset.uri)
      ? asset.uri
      : undefined;
  return { id: randomUUID(), asset, name: asset.name, source };
}

async function choose(kind: string, remaining: number): Promise<DocumentPickerAsset[]> {
  if (kind === 'files' || (kind === 'photos' && Platform.OS === 'web')) {
    const result = await getDocumentAsync({
      multiple: true,
      type: kind === 'photos' ? ['image/*', 'video/*'] : '*/*',
      copyToCacheDirectory: true,
      base64: false,
    });
    return result.assets ?? [];
  }
  if (kind !== 'photos') return [];
  const result = await launchImageLibraryAsync({
    mediaTypes: ['images', 'videos'],
    allowsMultipleSelection: remaining > 1,
    selectionLimit: remaining,
    quality: 1,
  });
  return (result.assets ?? []).map((asset) => ({
    uri: asset.uri,
    name: asset.fileName || (asset.type === 'video' ? 'video.mp4' : 'photo.jpg'),
    size: asset.fileSize,
    mimeType: asset.mimeType ?? (asset.type === 'video' ? 'video/mp4' : 'image/jpeg'),
    lastModified: asset.file?.lastModified ?? Date.now(),
    file: asset.file,
  }));
}

export function AddAttachment({
  disabled,
  pick,
  capture,
}: {
  disabled: boolean;
  pick: (kind: string) => void;
  capture?: (photo: AttachmentCameraPhoto) => void;
}) {
  const { t } = useTranslation();
  // An iOS permission prompt can briefly put the app into the inactive state.
  // Bloom still dismisses a running lens or a capture when leaving foreground.
  const visible = useScreenVisible() || AppState.currentState === 'inactive';
  const camera = visible && !disabled && capture;
  return (
    <AttachmentMenu
      key={disabled || !visible ? 'inactive' : camera ? 'camera' : 'files'}
      label={t('allo.attachment.add')}
      layout="list"
      camera={
        camera
          ? {
              Preview: AttachmentPreview,
              onCapture: camera,
              labels: {
                back: t('allo.attachment.back'),
                shutter: t('allo.attachment.shutter'),
                options: t('allo.attachment.options'),
                frontCamera: t('allo.attachment.frontCamera'),
                backCamera: t('allo.attachment.backCamera'),
                opening: t('allo.attachment.opening'),
                denied: t('allo.attachment.denied'),
                unavailable: t('allo.attachment.unavailable'),
                failed: t('allo.attachment.failed'),
              },
            }
          : undefined
      }
      items={[
        ...(camera
          ? [{ id: 'camera', label: t('allo.attachment.camera'), icon: RiCameraLine }]
          : []),
        { id: 'photos', label: t('allo.attachment.photos'), icon: RiImageLine },
        { id: 'files', label: t('allo.attachment.files'), icon: RiAttachmentLine },
      ]}
      onSelect={pick}
    >
      <ComposerIconButton
        icon={RiAttachmentLine}
        disabled={disabled || !visible}
        accessibilityLabel={t('allo.inbox.attach')}
      />
    </AttachmentMenu>
  );
}

export function useAttachments(chat: AlloChat | null, draft: ChatDraft, target?: string) {
  const account = useAlloAccount(chat?.accountId ?? '');
  const scope = useRef<{
    chat: AlloChat | null;
    account: AccountClient;
    draft: ChatDraft;
    target?: string;
  }>(undefined);
  const { busy, error, run, setError } = useTask();
  useEffect(() => {
    scope.current = { chat, account, draft, target };
    return () => {
      scope.current = undefined;
    };
  }, [chat, account, draft, target]);
  function isCurrent() {
    const held = scope.current;
    return () =>
      Boolean(
        held &&
          held === scope.current &&
          held.chat === chat &&
          held.account === account &&
          held.draft === draft &&
          held.target === target,
      );
  }

  async function save(file: Attachment, live: () => boolean) {
    const current = isCurrent();
    if (!chat || !current() || !live()) return;
    const encrypted = await downloadEncrypted(account, file);
    if (!current() || !live()) return;
    const bytes = await chat.openFile(file, encrypted);
    try {
      if (!current() || !live()) return;
      assertCurrent(account);
      await saveLocal(bytes, file.name);
    } finally {
      bytes.fill(0);
    }
  }

  function pick(kind: string) {
    const live = isCurrent();
    const remaining = attachmentLimit - draft.snapshot().items.length;
    if (!chat || !target || !remaining || busy || draft.snapshot().sending) return;
    void run(async () => {
      assertCurrent(account);
      const selected = await choose(kind, remaining);
      if (!live()) {
        for (const asset of selected) releaseLocal(asset.uri);
        return;
      }
      try {
        assertCurrent(account);
      } catch (error) {
        for (const asset of selected) releaseLocal(asset.uri);
        throw error;
      }
      if (!draft.add(selected.map(pickedFile))) setError('allo.attachment.limit');
    }, 'allo.attachment.notOpened');
  }

  function capture(photo: AttachmentCameraPhoto) {
    const live = isCurrent();
    if (!chat || !target || !live()) {
      photo.release();
      return;
    }
    try {
      assertCurrent(account);
    } catch {
      photo.release();
      setError('allo.attachment.notOpened');
      return;
    }
    const item = pickedFile({
      name: 'photo.jpg',
      uri: photo.uri,
      mimeType: 'image/jpeg',
      lastModified: Date.now(),
    });
    // Draft.add takes ownership even when another attachment has filled the last slot.
    setError(draft.add([item]) ? '' : 'allo.attachment.limit');
  }

  function reattach(file: Attachment) {
    const live = isCurrent();
    if (!chat || !target || !isPhoto(file) || busy || draft.snapshot().sending) return;
    void run(async () => {
      const format = medium(file.mime);
      if (format?.kind !== 'image') return;
      const encrypted = await downloadEncrypted(account, file);
      if (!live()) return;
      const bytes = await chat.openFile(file, encrypted);
      try {
        if (!live()) return;
        const copy = await createPreview(format, bytes);
        let handedOff = false;
        try {
          if (!live()) return;
          assertCurrent(account);
          const item = pickedFile({
            uri: copy.uri,
            name: safeName(file.name),
            size: bytes.length,
            mimeType: format.mime,
            lastModified: Date.now(),
          });
          handedOff = true;
          if (!draft.add([item])) setError('allo.attachment.limit');
        } finally {
          if (!handedOff) copy.dispose();
        }
      } finally {
        bytes.fill(0);
      }
    }, 'allo.attachment.notOpened');
  }

  function upload() {
    const live = isCurrent();
    let settings: Promise<ReturnType<typeof encoding>> | undefined;
    return async (item: PendingAttachment, caption: string) => {
      if (!chat || !target || !live()) throw new Error('chat_closed');
      settings ??= readQuality(account)
        .catch(() => 'hd' as const)
        .then(async (quality) =>
          encoding(quality, quality === 'original' && (await entitled(account).catch(() => false))),
        );
      const level = await settings;
      assertCurrent(account);
      if (!live()) throw new Error('chat_closed');
      const file = await prepare(item.asset, level);
      try {
        assertCurrent(account);
        if (!live()) throw new Error('chat_closed');
        await chat.attachment(target, file, caption, (bytes) => sendEncrypted(account, bytes));
      } finally {
        file.bytes.fill(0);
      }
    };
  }
  return { pick, capture, upload, reattach, save, busy, error, clearError: () => setError('') };
}
