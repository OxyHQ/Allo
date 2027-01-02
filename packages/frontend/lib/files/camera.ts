import type { AttachmentCameraPreviewProps } from '@oxy.so/bloom/chat-composer';

type Grant = { granted: boolean; canAskAgain: boolean };

export async function canUseCamera(
  camera: {
    getCameraPermissionsAsync(): Promise<Grant>;
    requestCameraPermissionsAsync(): Promise<Grant>;
  },
  live: () => boolean,
  foreground: () => boolean = live,
) {
  if (!live() || !foreground()) return false;
  let permission = await camera.getCameraPermissionsAsync();
  if (!permission.granted && permission.canAskAgain && live() && foreground()) {
    permission = await camera.requestCameraPermissionsAsync();
  }
  // The permission sheet may still be dismissing when the system resolves.
  // The viewfinder mounts only after foreground is restored.
  return permission.granted && live();
}

/** A browser permission prompt can outlive the chat, tab or lens that requested it. */
export function acquireCameraStream(
  devices: Pick<MediaDevices, 'getUserMedia'> | undefined,
  facing: AttachmentCameraPreviewProps['facing'],
  ready: (stream: MediaStream) => Promise<void>,
  unavailable: AttachmentCameraPreviewProps['onUnavailable'],
) {
  let live = true;
  let stream: MediaStream | undefined;
  const stop = () => {
    live = false;
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener('ended', ended);
      track.stop();
    }
    stream = undefined;
  };
  function ended() {
    if (live) {
      stop();
      unavailable('unavailable');
    }
  }
  async function open() {
    if (!devices?.getUserMedia) return ended();
    try {
      stream = await devices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: facing === 'front' ? 'user' : 'environment' } },
      });
      if (!live) return stop();
      const tracks = stream.getVideoTracks();
      if (!tracks.some((track) => track.readyState === 'live')) return ended();
      for (const track of tracks) track.addEventListener('ended', ended);
      await ready(stream);
    } catch (error) {
      if (!live) return;
      stop();
      unavailable(
        error instanceof Error && error.name === 'NotAllowedError' ? 'denied' : 'unavailable',
      );
    }
  }
  void open();
  return stop;
}
