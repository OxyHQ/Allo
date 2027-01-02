import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useEvent } from 'expo';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { useVideoPlayer } from 'expo-video';
import { Image } from 'expo-image';
import { createPlaybackSession } from '@oxy.so/bloom/audio-player';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { VideoView } from '@oxy.so/bloom/video-view';
import { Button } from '@oxy.so/bloom/button';
import { RiPauseFill } from '@oxy.so/bloom/icons/RiPauseFill';
import { RiPlayFill } from '@oxy.so/bloom/icons/RiPlayFill';
import { type Medium, mediaTime } from '@/lib/files/media';
import { Notice } from './State';

import { useCalls } from './calls/CallActions';

// Voice drafts, received audio and videos use the same playback owner. A play
// gesture supersedes the other clip without resuming it after a call or blur.
const playback = createPlaybackSession();

function usePlayback(player: { pause(): void }, playing: boolean) {
  const { active } = useCalls();
  const enabled = useScreenVisible() && !active;
  const held = useRef<(() => void) | undefined>(undefined);
  const release = useCallback(() => {
    held.current?.();
    held.current = undefined;
  }, []);
  const claim = useCallback(() => {
    if (!enabled || AppState.currentState === 'background') {
      player.pause();
      return;
    }
    held.current ??= playback.claim(player, () => {
      held.current = undefined;
      player.pause();
    });
    const current = held.current;
    return () => held.current === current;
  }, [enabled, player]);
  useEffect(() => {
    if (playing && enabled) claim();
    else {
      release();
      if (!enabled && playing) player.pause();
    }
  }, [enabled, player, playing, claim, release]);
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        release();
        player.pause();
      }
    });
    return () => {
      listener.remove();
      release();
    };
  }, [player, release]);
  return { enabled, claim, release };
}

export function InlineVideo({
  uri,
  label,
  width = 238,
  aspectRatio = 238 / 184,
}: {
  uri: string;
  label: string;
  width?: number;
  aspectRatio?: number;
}) {
  const player = useVideoPlayer({ uri, useCaching: false, contentType: 'progressive' });
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: false });
  usePlayback(player, isPlaying);
  if (status === 'error') return <Notice message="allo.attachment.notOpened" />;
  return (
    <VideoView
      player={player}
      nativeControls
      accessibilityLabel={label}
      contentFit="contain"
      style={{ width, aspectRatio }}
    />
  );
}

export function ChannelVideo({ uri, label }: { uri: string; label: string }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <Button appearance="subtle" icon={RiPlayFill} onPress={() => setOpen(true)}>
        {label}
      </Button>
    );
  return <InlineVideo uri={uri} label={label} />;
}

export function InlineAudio({ uri }: { uri: string }) {
  const { t } = useTranslation();
  const player = useAudioPlayer(uri);
  const status = useAudioPlayerStatus(player);
  const [failed, fail] = useState(false);
  const position = `${mediaTime(status.currentTime)} / ${mediaTime(status.duration)}`;
  const { enabled, claim, release } = usePlayback(player, status.playing);
  async function toggle() {
    if (status.playing) return player.pause();
    const current = claim();
    if (!current) return;
    if (status.didJustFinish || (status.duration > 0 && status.currentTime >= status.duration))
      await player.seekTo(0);
    if (current()) player.play();
  }
  if (failed || status.error) return <Notice message="allo.voice.unplayable" />;
  return (
    <Button
      appearance="subtle"
      disabled={!enabled || !status.isLoaded}
      accessibilityLabel={t(status.playing ? 'allo.voice.pause' : 'allo.voice.play')}
      icon={status.playing ? RiPauseFill : RiPlayFill}
      onPress={() =>
        void toggle().catch(() => {
          release();
          fail(true);
        })
      }
    >
      {position}
    </Button>
  );
}

export function PreviewContent({
  uri,
  format,
  name,
  aspectRatio,
  maxWidth,
}: {
  uri: string;
  format: Medium;
  name: string;
  aspectRatio?: number;
  maxWidth?: number;
}) {
  const width = maxWidth ? Math.max(80, Math.min(238, maxWidth - 28)) : 238;
  const [failed, fail] = useState(false);
  if (failed) return <Notice message="allo.attachment.notOpened" />;
  if (format.kind === 'video')
    return <InlineVideo uri={uri} label={name} width={width} aspectRatio={aspectRatio} />;
  if (format.kind === 'audio') return <InlineAudio uri={uri} />;
  return (
    <View className="overflow-hidden rounded-xl">
      <Image
        source={{ uri }}
        accessibilityLabel={name}
        cachePolicy="none"
        contentFit="contain"
        style={{ width, aspectRatio: 238 / 216 }}
        onError={() => fail(true)}
      />
    </View>
  );
}
