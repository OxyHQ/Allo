import { useRef, useEffect, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAudioPlayer } from 'expo-audio';
import { useChats } from './Session';

const subscribers = new Set<() => void>();
const key = 'bloom.kv:allo.media:sounds';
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
    const read =
      Platform.OS === 'web'
        ? Promise.resolve(localStorage.getItem(key))
        : AsyncStorage.getItem(key);
    void read
      .then((value) => notify(value !== 'off'))
      .catch(() => console.warn('Allo could not read sound settings'));
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => enabled,
    () => true,
  );
}
export async function setSounds(on: boolean) {
  const value = on ? 'on' : 'off';
  if (Platform.OS === 'web') localStorage.setItem(key, value);
  else await AsyncStorage.setItem(key, value);
  notify(on);
}

export function Effects() {
  const { chat, state } = useChats();
  const on = useSounds();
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
  }, [state, chat, on, incoming, outgoing]);
  return null;
}
