import type { AttachmentCameraPreviewProps } from '@oxy.so/bloom/chat-composer';
import { useEffect, useRef } from 'react';
import { acquireCameraStream } from '@/lib/files/camera';
import { releaseLocal } from '@/lib/files/transfer';

async function takePhoto(video: HTMLVideoElement) {
  if (document.hidden || video.readyState < 2) throw new Error('camera_not_ready');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('camera_not_ready');
  context.drawImage(video, 0, 0);
  const photo = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', 0.95),
  );
  if (!photo?.size) throw new Error('camera_failed');
  const uri = URL.createObjectURL(photo);
  return { uri, release: () => releaseLocal(uri) };
}

export function AttachmentPreview({
  facing,
  onReady,
  onUnavailable,
}: AttachmentCameraPreviewProps) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current;
    if (!element || document.hidden) return;
    const stop = acquireCameraStream(
      navigator.mediaDevices,
      facing,
      async (stream) => {
        element.srcObject = stream;
        await element.play();
        if (element.srcObject === stream && !document.hidden) {
          onReady(() => takePhoto(element));
        }
      },
      onUnavailable,
    );
    const close = () => {
      stop();
      element.srcObject = null;
    };
    const changed = () => {
      if (document.hidden) close();
    };
    document.addEventListener('visibilitychange', changed);
    window.addEventListener('pagehide', close);
    return () => {
      document.removeEventListener('visibilitychange', changed);
      window.removeEventListener('pagehide', close);
      close();
    };
  }, [facing, onReady, onUnavailable]);
  return (
    <video
      ref={video}
      playsInline
      muted
      autoPlay
      disablePictureInPicture
      style={{
        width: '100%',
        height: '100%',
        objectFit: 'cover',
        transform: facing === 'front' ? 'scaleX(-1)' : undefined,
      }}
    />
  );
}
