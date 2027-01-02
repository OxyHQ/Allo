import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState, Pressable, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ImageMessage } from '@oxy.so/bloom/message-media';
import {
  ZoomableMediaGallery,
  type ZoomableMediaGalleryHandle,
} from '@oxy.so/bloom/zoomable-media-gallery';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { Box } from '@oxy.so/bloom/skeleton';
import { Button } from '@oxy.so/bloom/button';
import { RiImageLine } from '@oxy.so/bloom/icons/RiImageLine';
import type { AlloChat } from '@/lib/chat/chat';
import type { Attachment, Message } from '@/lib/chat/record';
import { downloadEncrypted } from '@/lib/files/assets';
import { createPreview } from '@/lib/files/preview';
import { medium, type Preview } from '@/lib/files/media';
import { type AccountClient, assertCurrent, useAlloAccount } from '../lib/requests';
import { photoPolicy, PhotoPool, photoAspect } from '@/lib/files/photos';
import { Notice } from './State';

type Album = NonNullable<ReturnType<PhotoPool['album']>>;
type Photos = {
  pool: PhotoPool;
  show: (file: Attachment, album: readonly Attachment[]) => void;
};
const Context = createContext<Photos | null>(null);

function createPool(chat: AlloChat, account: AccountClient) {
  return new PhotoPool(async (file, live) => {
    const format = medium(file.mime);
    if (format?.kind !== 'image' || !live()) return;
    assertCurrent(account);
    const encrypted = await downloadEncrypted(account, file);
    if (!live()) return;
    const bytes = await chat.openFile(file, encrypted);
    try {
      if (!live()) return;
      assertCurrent(account);
      const preview = await createPreview(format, bytes);
      try {
        assertCurrent(account);
        return preview;
      } catch (error) {
        preview.dispose();
        throw error;
      }
    } finally {
      bytes.fill(0);
    }
  });
}

// Keep the viewer out of the virtualized list. It can outlive a recycled
// thumbnail, but never its account, room, message or foreground session.
export function ConversationPhotos({
  chat,
  scope,
  messages,
  children,
}: {
  chat: AlloChat;
  scope: string;
  messages: readonly Message[];
  children: ReactNode;
}) {
  const [front, foreground] = useState(
    AppState.currentState == null || AppState.currentState === 'active',
  );
  const active = useScreenVisible() && front;
  const account = useAlloAccount(chat.accountId);
  const [viewer, setViewer] = useState<{ album: Album; scope: string; pool: PhotoPool }>();
  const pool = useMemo(() => (active ? createPool(chat, account) : null), [active, chat, account]);
  const photos = useMemo<Photos | null>(
    () =>
      pool && {
        pool,
        show(file, ordered) {
          const album = pool.album(file, ordered);
          if (album) setViewer({ album, scope, pool });
        },
      },
    [pool, scope],
  );
  const valid =
    viewer &&
    active &&
    viewer.scope === scope &&
    viewer.pool === pool &&
    viewer.album.images.every(({ file }) =>
      messages.some((item) => item.attachment === file && !item.pending),
    );

  useEffect(() => {
    if (viewer && !valid) setViewer(undefined);
  }, [viewer, valid]);
  useEffect(() => () => viewer?.album.release(), [viewer]);
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') setViewer(undefined);
      foreground(state === 'active');
    });
    return () => listener.remove();
  }, []);
  useEffect(() => () => pool?.clear(), [pool]);
  return (
    <Context.Provider value={photos}>
      {children}
      {valid && viewer ? (
        <AlbumViewer album={viewer.album} close={() => setViewer(undefined)} />
      ) : null}
    </Context.Provider>
  );
}

function AlbumViewer({ album, close }: { album: Album; close(): void }) {
  const ref = useRef<ZoomableMediaGalleryHandle>(null);
  useEffect(() => {
    ref.current?.open(
      album.images.map(({ file, uri }) => ({
        uri,
        shareUrl: null,
        aspectRatio: photoAspect(file),
        cachePolicy: 'none' as const,
      })),
      album.index,
    );
  }, [album]);
  return (
    <ZoomableMediaGallery
      ref={ref}
      appearance="adaptive"
      onOpenChange={(open) => {
        if (!open) close();
      }}
    />
  );
}

type TileProps = {
  file: Attachment;
  album?: readonly Attachment[];
  compact?: boolean;
  auto?: boolean;
  maxWidth?: number;
};

export function PhotoTile({ file, album, auto, compact, maxWidth = 262 }: TileProps) {
  const { t } = useTranslation();
  const photos = useContext(Context);
  const [attempt, request] = useState<{ photos: Photos; file: Attachment }>();
  const [failed, fail] = useState(false);
  const [loaded, display] = useState<{ pool: PhotoPool; file: Attachment; preview: Preview }>();
  const pool = photos?.pool;
  const waiting = useRef<Photos | undefined>(undefined);
  const available = Boolean(pool && file.id);
  const { reserve, automatic } = photoPolicy(file, auto, compact);
  const requested = attempt?.photos === photos && attempt?.file === file ? attempt : undefined;
  const enabled = available && (requested || automatic);
  const preview =
    enabled && loaded?.pool === pool && loaded?.file === file ? loaded.preview : undefined;
  useEffect(() => {
    if (!enabled || !pool) {
      waiting.current = undefined;
      return;
    }
    let live = true;
    const lease = pool.acquire(file);
    fail(false);
    void lease.ready.then((result) => {
      if (!live) return;
      if (result) display({ pool, file, preview: result });
      else {
        waiting.current = undefined;
        fail(true);
      }
    });
    return () => {
      live = false;
      lease.release();
      display(undefined);
    };
  }, [pool, file, enabled]);

  useEffect(() => {
    if (preview && photos && waiting.current === photos) {
      waiting.current = undefined;
      photos.show(file, album ?? [file]);
    }
  }, [photos, preview, file, album]);
  const press = () => {
    if (preview && photos) photos.show(file, album ?? [file]);
    else if (photos) {
      waiting.current = photos;
      if (!enabled || failed) request({ photos, file });
    }
  };
  const label = t('allo.inbox.openPhoto') + (file.name ? ` · ${file.name}` : '');
  const width = compact ? maxWidth : Math.min(262, maxWidth);
  const ratio = compact ? 1 : Math.min(2, Math.max(0.7, photoAspect(file) ?? 4 / 3));
  const height = Math.round(width / ratio);
  if (preview)
    return (
      <ImageMessage
        source={{ uri: preview.uri }}
        maxWidth={width}
        maxHeight={height}
        aspectRatio={ratio}
        radius={compact ? 10 : 0}
        onPress={press}
        accessibilityLabel={label}
      />
    );
  if ((enabled || reserve) && !failed)
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ busy: Boolean(enabled) }}
        onPress={press}
      >
        <Box width={width} height={height} borderRadius={compact ? 10 : 0} />
      </Pressable>
    );
  return (
    <View style={{ maxWidth: width }}>
      <Button
        icon={RiImageLine}
        appearance="subtle"
        disabled={!available}
        onPress={press}
        accessibilityLabel={label}
      >
        {compact ? undefined : file.name || t('allo.attachment.photo')}
      </Button>
      {failed ? <Notice message="allo.attachment.notOpened" /> : null}
    </View>
  );
}
