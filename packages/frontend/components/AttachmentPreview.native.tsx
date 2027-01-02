import type { AttachmentCameraPreviewProps } from '@oxy.so/bloom/chat-composer';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet } from 'react-native';
import { canUseCamera } from '@/lib/files/camera';
import { releaseLocal } from '@/lib/files/transfer';

type Camera = typeof import('expo-camera').CameraView;

export function AttachmentPreview({
  facing,
  onReady,
  onUnavailable,
}: AttachmentCameraPreviewProps) {
  const [Viewfinder, setViewfinder] = useState<Camera>();
  const lens = useRef<InstanceType<Camera> | null>(null);
  const visible = useScreenVisible();
  useEffect(() => {
    let live = true;
    const current = () => live && AppState.currentState !== 'background';
    async function open() {
      const { Camera, CameraView } = await import('expo-camera');
      const granted = await canUseCamera(
        Camera,
        current,
        () => AppState.currentState == null || AppState.currentState === 'active',
      );
      if (!current()) return;
      if (!granted) return onUnavailable('denied');
      setViewfinder(() => CameraView);
    }
    void open().catch(() => {
      if (live) onUnavailable('unavailable');
    });
    return () => {
      live = false;
    };
  }, [onUnavailable]);

  if (!Viewfinder || !visible) return null;
  return (
    <Viewfinder
      ref={lens}
      facing={facing}
      mode="picture"
      mute
      style={StyleSheet.absoluteFill}
      onMountError={() => onUnavailable('unavailable')}
      onCameraReady={() =>
        onReady(async () => {
          const photo = await lens.current?.takePictureAsync({ quality: 1 });
          if (!photo?.uri) throw new Error('camera_failed');
          return { uri: photo.uri, release: () => releaseLocal(photo.uri) };
        })
      }
    />
  );
}
