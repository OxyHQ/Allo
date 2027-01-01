import { useEffect, useState } from 'react';
import { AppState, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useEvent } from 'expo';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { useVideoPlayer } from 'expo-video';
import { Image } from 'expo-image';
import { VideoView } from '@oxy.so/bloom/video-view';
import { Button } from '@oxy.so/bloom/button';
import { RiPauseFill } from '@oxy.so/bloom/icons/RiPauseFill';
import { RiPlayFill } from '@oxy.so/bloom/icons/RiPlayFill';
import { type Medium, mediaTime } from '@/lib/files/media';
import { Notice } from './State';

import { useCalls } from './calls/Calls';
function usePause(player: { pause(): void }) {
  const { active } = useCalls();
  useEffect(() => {
    if (active) player.pause();
  }, [active, player]);
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') player.pause();
    });
    return () => listener.remove();
  }, [player]);
}

export function InlineVideo({ uri, label }: { uri: string; label: string }) {
  const player = useVideoPlayer({ uri, useCaching: false, contentType: 'progressive' });
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  usePause(player);
  if (status === 'error') return <Notice message="allo.attachment.notOpened" />;
  return (
    <VideoView
      player={player}
      nativeControls
      accessibilityLabel={label}
      contentFit="contain"
      style={{ width: 238, height: 184 }}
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
  usePause(player);
  async function toggle() {
    if (status.playing) return player.pause();
    if (status.didJustFinish || (status.duration > 0 && status.currentTime >= status.duration))
      await player.seekTo(0);
    player.play();
  }
  if (failed || status.error) return <Notice message="allo.voice.unplayable" />;
  return (
    <Button
      appearance="subtle"
      disabled={!status.isLoaded}
      accessibilityLabel={t(status.playing ? 'allo.voice.pause' : 'allo.voice.play')}
      icon={status.playing ? RiPauseFill : RiPlayFill}
      onPress={() => void toggle().catch(() => fail(true))}
    >
      {position}
    </Button>
  );
}

export function PreviewContent({
  uri,
  format,
  name,
}: {
  uri: string;
  format: Medium;
  name: string;
}) {
  const [failed, fail] = useState(false);
  if (failed) return <Notice message="allo.attachment.notOpened" />;
  if (format.kind === 'video') return <InlineVideo uri={uri} label={name} />;
  if (format.kind === 'audio') return <InlineAudio uri={uri} />;
  return (
    <View className="overflow-hidden rounded-xl">
      <Image
        source={{ uri }}
        accessibilityLabel={name}
        cachePolicy="none"
        contentFit="contain"
        style={{ width: 238, height: 216 }}
        onError={() => fail(true)}
      />
    </View>
  );
}
