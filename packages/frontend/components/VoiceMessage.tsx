import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { AppState, Platform, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { VoiceRecorder } from '@oxy.so/bloom/chat-composer';
import { useScreenVisible } from '@oxy.so/bloom/screen';
import { Button } from '@oxy.so/bloom/button';
import type { AlloChat } from '@/lib/chat/chat';
import { readLocal, releaseLocal } from '@/lib/files/transfer';
import { sendEncrypted } from '@/lib/files/assets';
import { medium, matchesMedia } from '@/lib/files/media';
import { assertCurrent, isCurrentAccount, useAlloAccount, useTask } from '../lib/requests';
import { InlineAudio } from './Media';
import { replyText } from '@/lib/chat/timeline';
import type { ChatDraft } from '@/lib/chat/drafts';
import { Notice } from './State';

const restorePlayback = () => setAudioModeAsync({ allowsRecording: false }).catch(() => {});
export function useVoiceMessage(
  chat: AlloChat | null,
  target?: string,
  interrupted = false,
  draft?: ChatDraft,
) {
  const { t } = useTranslation();
  const account = useAlloAccount(chat?.accountId ?? '');
  const { busy, run, error, setError } = useTask();
  const visible = useScreenVisible();
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const progress = useAudioRecorderState(recorder, 250);
  const generation = useRef(0);
  const held = useRef<string>(undefined);
  const [uri, preview] = useState<string>();
  const [recording, record] = useState(false);
  const [duration, seconds] = useState(0);
  const elapsed = progress.durationMillis / 1000;
  function discard() {
    generation.current++;
    if (held.current) releaseLocal(held.current);
    held.current = undefined;
    preview(undefined);
    setError('');
    record(false);
  }
  useEffect(() => {
    if (!chat || !target || !visible || !isCurrentAccount(account)) {
      preview(undefined);
      record(false);
      return;
    }
    function release() {
      generation.current++;
      if (held.current) releaseLocal(held.current);
      held.current = undefined;
      if (recorder.isRecording) {
        void recorder
          .stop()
          .then(() => {
            if (recorder.uri) releaseLocal(recorder.uri);
          })
          .catch(() => {})
          .finally(restorePlayback);
      }
    }
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        release();
        preview(undefined);
        record(false);
      }
    });
    return () => {
      listener.remove();
      release();
    };
  }, [recorder, target, chat, visible, account]);
  function start() {
    if (!chat || !target || !visible || interrupted || busy || uri || recording) return;
    const ticket = ++generation.current;
    void run(async () => {
      assertCurrent(account);
      if (!(await requestRecordingPermissionsAsync()).granted)
        throw new Error('microphone_unavailable');
      if (ticket !== generation.current) return;
      try {
        await setAudioModeAsync({ allowsRecording: true });
        if (ticket !== generation.current) {
          await restorePlayback();
          return;
        }
        assertCurrent(account);
        await recorder.prepareToRecordAsync();
        recorder.record();
        if (ticket !== generation.current) {
          await recorder.stop();
          if (recorder.uri) releaseLocal(recorder.uri);
          await restorePlayback();
          return;
        }
        record(true);
      } catch (issue) {
        await restorePlayback();
        throw issue;
      }
    }, 'allo.voice.error');
  }
  function finish(keep: boolean) {
    if (!recording || busy) return;
    const ticket = generation.current;
    void run(async () => {
      try {
        seconds(Math.max(0, recorder.getStatus().durationMillis / 1000));
        await recorder.stop();
        const path = recorder.uri;
        if (!path) throw new Error('audio_unavailable');
        if (!keep || ticket !== generation.current) releaseLocal(path);
        else {
          held.current = path;
          preview(path);
        }
      } finally {
        record(false);
        await restorePlayback();
      }
    }, 'allo.voice.error');
  }
  // Preserve a voice-note draft if an incoming call interrupts recording.
  const preserveDraft = useEffectEvent(() => finish(true));
  useEffect(() => {
    if (interrupted && recording && !busy) preserveDraft();
  }, [interrupted, recording, busy]);
  function send() {
    if (!chat || !target || !uri || busy) return;
    const ticket = generation.current;
    void run(async () => {
      assertCurrent(account);
      const bytes = await readLocal(uri);
      try {
        const format = medium(Platform.OS === 'web' ? 'audio/webm' : 'audio/mp4');
        if (!format || !matchesMedia(format, bytes)) throw new Error('unsupported_recording');
        if (ticket !== generation.current) return;
        assertCurrent(account);
        const quote = draft?.snapshot().quote ?? '';
        await chat.attachment(
          target,
          { bytes, mime: format.mime, name: `voice.${format.extension}`, duration },
          replyText('', quote),
          (encrypted) => sendEncrypted(account, encrypted),
        );
        if (quote && draft?.snapshot().quote === quote) draft.edit({ quote: '' });
        discard();
      } finally {
        bytes.fill(0);
      }
    }, 'allo.attachment.notSent');
  }
  const controls = recording ? (
    <VoiceRecorder
      state="locked"
      seconds={elapsed}
      onCancel={() => finish(false)}
      onSend={() => finish(true)}
      labels={{
        cancel: t('allo.voice.discard'),
        recording: t('allo.voice.record'),
        send: t('allo.voice.stop'),
      }}
    />
  ) : uri ? (
    <View className="flex-row flex-wrap items-center justify-center gap-2 p-2">
      <Button appearance="plain" disabled={busy} onPress={discard}>
        {t('allo.voice.discard')}
      </Button>
      <InlineAudio uri={uri} />
      <Button disabled={busy} onPress={send}>
        {t('allo.voice.send')}
      </Button>
    </View>
  ) : busy ? (
    <Notice message="allo.voice.opening" />
  ) : undefined;
  return { start, controls, error, active: Boolean(recording || busy || uri) };
}
