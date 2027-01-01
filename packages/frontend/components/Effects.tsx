import { useRef, useEffect, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import { readEffects, writeEffects } from '@/lib/chat/preferences';
import { useMailbox } from './Mailbox';
import { useAudioPlayer } from 'expo-audio';
import { useChats } from './Session';

const subscribers = new Set<() => void>();

let enabled = true;
let loaded = false;
function subscribe(change: () => void) {
  subscribers.add(change);
  return () => subscribers.delete(change);
}
function notify(value: boolean) {
  enabled = value;
  for (const subscriber of subscribers) subscriber();
}
export function useSounds() {
  useEffect(() => {
    if (loaded) return;
    loaded = true;
    try {
      notify(readEffects() !== 'off');
    } catch {
      console.warn('Allo could not read sound settings');
    }
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => enabled,
    () => true,
  );
}
export async function setSounds(on: boolean) {
  const value = on ? 'on' : 'off';
  writeEffects(value);
  notify(on);
}

export function Effects() {
  const { chat, state } = useChats();
  const on = useSounds();
  const { folders, reset } = useMailbox();
  useEffect(() => {
    if (state.phase === 'revoked') reset();
  }, [state.phase, reset]);
  const incoming = useAudioPlayer(
    Platform.OS === 'web'
      ? require('../assets/bloom-receive.mp3')
      : require('../assets/bloom-receive-notice.wav'),
  );
  const outgoing = useAudioPlayer(
    Platform.OS === 'web'
      ? require('../assets/bloom-send.mp3')
      : require('../assets/bloom-send-notice.wav'),
  );
  const previous = useRef<Set<string>>(undefined);
  useEffect(() => {
    const before = previous.current;
    previous.current =
      state.phase === 'ready' ? new Set(state.messages.map((row) => row.id)) : undefined;
    const message = state.messages.at(-1);
    if (
      !before ||
      !on ||
      !message ||
      message.pending ||
      folders.quiet[message.conversationId] ||
      before.has(message.id) ||
      AppState.currentState !== 'active'
    )
      return;
    if (
      Math.abs(Date.now() - message.at) > 30000 ||
      state.conversations.some((row) => row.id === message.conversationId && row.request)
    )
      return;
    const cue = message.sender === chat?.accountId ? outgoing : incoming;
    void cue
      .seekTo(0)
      .then(() => cue.play())
      .catch(() => console.warn('Allo could not play the cue'));
  }, [state, chat, on, incoming, outgoing, folders.quiet]);
  return null;
}
