import { describe, expect, it } from 'bun:test';
import { acquireCameraStream, canUseCamera } from '../lib/files/camera';

describe('photo permission', () => {
  const denied = { granted: false, canAskAgain: false };
  const allowed = { granted: true, canAskAgain: true };

  it('uses an existing grant without repeating the prompt or requesting audio', async () => {
    let prompts = 0;
    const camera = {
      async getCameraPermissionsAsync() {
        return allowed;
      },
      async requestCameraPermissionsAsync() {
        prompts++;
        return denied;
      },
    };
    expect(await canUseCamera(camera, () => true)).toBe(true);
    expect(
      await canUseCamera(
        {
          ...camera,
          async getCameraPermissionsAsync() {
            return denied;
          },
        },
        () => true,
      ),
    ).toBe(false);
    expect(prompts).toBe(0);
  });

  it('never prompts after leaving a chat or mounts a late permission grant', async () => {
    let prompts = 0;
    let live = true;
    const camera = {
      async getCameraPermissionsAsync() {
        return { ...denied, canAskAgain: true };
      },
      async requestCameraPermissionsAsync() {
        prompts++;
        live = false;
        return allowed;
      },
    };
    const cancelled = canUseCamera(camera, () => live);
    live = false;
    expect(await cancelled).toBe(false);
    expect(prompts).toBe(0);
    live = true;
    expect(await canUseCamera(camera, () => live)).toBe(false);
    expect(prompts).toBe(1);
    expect(await canUseCamera(camera, () => true)).toBe(true);
  });

  it('does not prompt while inactive and accepts a grant before the system sheet has dismissed', async () => {
    let foreground = false;
    let prompts = 0;
    const camera = {
      async getCameraPermissionsAsync() {
        return { ...denied, canAskAgain: true };
      },
      async requestCameraPermissionsAsync() {
        prompts++;
        foreground = false;
        return allowed;
      },
    };
    expect(
      await canUseCamera(
        camera,
        () => true,
        () => foreground,
      ),
    ).toBe(false);
    expect(prompts).toBe(0);
    foreground = true;
    expect(
      await canUseCamera(
        camera,
        () => true,
        () => foreground,
      ),
    ).toBe(true);
    expect(prompts).toBe(1);
  });
});

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function fixture() {
  const events: string[] = [];
  const track = Object.assign(new EventTarget(), {
    readyState: 'live',
    stop() {
      events.push('stop');
    },
  });
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
  return { events, track, stream };
}

describe('web viewfinder', () => {
  it.each(['front', 'back'] as const)(
    'requests only the %s video track and stops it exactly once',
    async (facing) => {
      const { events, track, stream } = fixture();
      const stop = acquireCameraStream(
        {
          async getUserMedia(constraints) {
            expect(constraints).toEqual({
              audio: false,
              video: { facingMode: { ideal: facing === 'front' ? 'user' : 'environment' } },
            });
            return stream;
          },
        },
        facing,
        async (current) => {
          expect(current).toBe(stream);
          events.push('preview');
        },
        (reason) => events.push(reason),
      );
      await settle();
      expect(events).toEqual(['preview']);
      stop();
      stop();
      track.dispatchEvent(new Event('ended'));
      expect(events).toEqual(['preview', 'stop']);
    },
  );

  it('releases a late grant after dismissal without attaching it to a video element', async () => {
    const { stream, events } = fixture();
    const stop = acquireCameraStream(
      { getUserMedia: async () => stream },
      'back',
      async () => {
        events.push('preview');
      },
      (reason) => events.push(reason),
    );
    stop();
    await settle();
    expect(events).toEqual(['stop']);
  });

  it.each(['ended', 'play failed'])('tears down the stream when %s', async (reason) => {
    const { events, stream, track } = fixture();
    const stop = acquireCameraStream(
      { getUserMedia: async () => stream },
      'back',
      async () => {
        if (reason === 'play failed') throw Error('lost video');
      },
      (value) => events.push(value),
    );
    await settle();
    track.dispatchEvent(new Event('ended'));
    stop();
    expect(events).toEqual(['stop', 'unavailable']);
  });

  it('reports denial separately from a missing camera and ignores a dismissed request', async () => {
    const events: string[] = [];
    const refused = {
      async getUserMedia() {
        const error = Error('test');
        error.name = 'NotAllowedError';
        throw error;
      },
    };
    const ready = async () => {
      events.push('preview');
    };
    const unavailable = (reason: string) => {
      events.push(reason);
    };
    acquireCameraStream(undefined, 'back', ready, unavailable);
    acquireCameraStream(refused, 'back', ready, unavailable);
    acquireCameraStream(refused, 'back', ready, unavailable)();
    await settle();
    expect(events).toEqual(['unavailable', 'denied']);
  });
});
