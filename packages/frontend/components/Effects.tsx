import { useRef, useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { incomingSound, outgoingSound } from '../lib/sounds';
import { readEffects, writeEffects } from '@/lib/chat/preferences';
import { useMailbox } from './Mailbox';
import { useAudioPlayer } from 'expo-audio';
import type { AlloChat } from '@/lib/chat/chat';
import { messageForSound } from '@/lib/chat/timeline';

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

export function Effects({ chat }: { chat: AlloChat }) {
  const state = useSyncExternalStore(chat.subscribe, chat.getSnapshot, chat.getSnapshot);
  const on = useSounds();
  const { folders, reset } = useMailbox();
  useEffect(() => {
    if (state.phase === 'revoked') reset();
  }, [state.phase, reset]);
  const incoming = useAudioPlayer(incomingSound);
  const outgoing = useAudioPlayer(outgoingSound);
  const previous = useRef<typeof state.messages | undefined>(undefined);
  useEffect(() => {
    const before = previous.current;
    previous.current = state.phase === 'ready' ? state.messages : undefined;
    if (!on || state.phase !== 'ready' || AppState.currentState !== 'active') return;
    const message = messageForSound(before, state.messages, Date.now());
    if (
      !message ||
      folders.quiet[message.conversationId] ||
      state.conversations.some((row) => row.id === message.conversationId && row.request)
    )
      return;
    const cue = message.sender === chat.accountId ? outgoing : incoming;
    void cue
      .seekTo(0)
      .then(() => cue.play())
      .catch(() => console.warn('Allo could not play the cue'));
  }, [state, chat, on, incoming, outgoing, folders.quiet]);
  return null;
}
