import type { DocumentPickerAsset } from 'expo-document-picker';
import { pendingId } from './record';
import { replyText } from './timeline';

export type PendingAttachment = {
  id: string;
  name: string;
  asset: DocumentPickerAsset;
  source?: string;
};
export type Delivery = {
  text: string;
  quote: string;
  items: readonly PendingAttachment[];
};
export type Draft = Delivery & {
  sending: boolean;
  failure?: 'allo.send.notSent' | 'allo.attachment.notSent';
  retry?: Delivery;
  batchSize?: number;
};

const empty: Draft = { text: '', quote: '', items: [], sending: false };
export const attachmentLimit = 10;

// Owned by one Mailbox, never persisted. Leaving a room keeps its draft;
// removing the room, revocation and logout release the temporary files.
export class ChatDraft {
  private state = empty;
  private listeners = new Set<() => void>();
  private discarded = false;
  private seed = '';

  constructor(private release: (uri: string) => void) {}

  snapshot = () => this.state;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };
  private set(change: Partial<Draft>) {
    if (this.discarded) return;
    this.state = { ...this.state, ...change };
    for (const notify of this.listeners) notify();
  }
  get composing() {
    const { text, quote, items, sending, retry } = this.state;
    return Boolean(text || quote || items.length || sending || retry);
  }
  edit(change: Partial<Pick<Draft, 'text' | 'quote'>>) {
    this.set({ ...change, failure: this.state.retry ? this.state.failure : undefined });
  }
  start(initial: string) {
    if (this.discarded || !initial || this.seed === initial) return;
    this.seed = initial;
    const { text } = this.state;
    if (text !== initial) this.edit({ text: text ? `${text}\n${initial}` : initial });
  }
  append(words: string) {
    if (this.discarded || this.state.sending || !words.trim()) return false;
    const { text } = this.state;
    this.edit({ text: text ? `${text}\n\n${words}` : words });
    return true;
  }
  add(files: readonly PendingAttachment[]) {
    if (
      this.discarded ||
      this.state.sending ||
      this.state.retry ||
      this.state.items.length + files.length > attachmentLimit
    ) {
      for (const file of files) this.release(file.asset.uri);
      return false;
    }
    this.set({ items: [...this.state.items, ...files], failure: undefined });
    return true;
  }
  private drop(file: PendingAttachment) {
    if (this.discarded) return;
    this.set({ items: this.state.items.filter((item) => item !== file), failure: undefined });
    this.release(file.asset.uri);
  }
  remove(id: string) {
    const file = this.state.items.find((item) => item.id === id);
    if (file && !this.state.sending) this.drop(file);
  }
  dismissRetry(retry: Delivery) {
    if (this.state.retry !== retry) return;
    this.set({ retry: undefined, failure: undefined });
    for (const file of retry.items) this.release(file.asset.uri);
  }
  discard() {
    const { items, retry } = this.state;
    this.discarded = true;
    this.state = empty;
    this.seed = '';
    for (const file of items) this.release(file.asset.uri);
    for (const file of retry?.items ?? []) this.release(file.asset.uri);
    for (const notify of this.listeners) notify();
    this.listeners.clear();
  }

  async send(
    message: (text: string) => Promise<void>,
    attachment: (file: PendingAttachment, caption: string) => Promise<void>,
    retry?: Delivery,
  ) {
    // The in-flight caption belongs to this handoff. Edits from now on belong
    // to the next message, even while the attachment strip is still draining.
    const { text, quote, items } = retry ?? this.state;
    if (
      this.discarded ||
      this.state.sending ||
      retry !== this.state.retry ||
      (!text.trim() && !items.length)
    )
      return false;
    let caption = replyText(text, quote);
    this.set({
      text: retry ? this.state.text : '',
      quote: retry ? this.state.quote : '',
      sending: true,
      items,
      batchSize: items.length,
      failure: undefined,
      retry: undefined,
    });
    try {
      if (!items.length) await message(caption);
      for (const file of items) {
        if (this.discarded) return false;
        await attachment(file, caption);
        if (this.discarded) return false;
        this.drop(file);
        caption = '';
      }
      return !this.discarded;
    } catch (error) {
      if (this.discarded) return false;
      const remaining = this.state.items;
      const first = remaining.length === items.length;
      const failed = { text: first ? text : '', quote: first ? quote : '', items: remaining };
      const failure = items.length ? 'allo.attachment.notSent' : 'allo.send.notSent';
      // Restore the original in place only if the field is still empty. A
      // separate retry retains exactly the unacknowledged files and caption.
      if (this.state.text || this.state.quote) this.set({ retry: failed, items: [], failure });
      else this.set({ ...failed, failure });
      throw error;
    } finally {
      this.set({ sending: false, batchSize: undefined });
    }
  }
}

export class Drafts {
  private entries = new Map<string, ChatDraft>();
  constructor(private release: (uri: string) => void) {}
  for(id: string) {
    const held = this.entries.get(id);
    if (held) return held;
    const draft = new ChatDraft(this.release);
    this.entries.set(id, draft);
    return draft;
  }
  // Before the first direct message settles the route is the person's id.
  // Carry their unsubmitted draft to the durable room exactly once. An
  // already-open room is authoritative, and groups never inherit a DM.
  direct(peer: string, room?: string) {
    const waiting = pendingId(peer);
    if (!room || waiting === room) return this.for(waiting);
    const pending = this.entries.get(waiting);
    if (pending && !this.entries.has(room)) {
      this.entries.set(room, pending);
      this.entries.delete(waiting);
    }
    return this.for(room);
  }
  composing(id: string) {
    return this.entries.get(id)?.composing ?? false;
  }
  delete(id: string) {
    this.entries.get(id)?.discard();
    this.entries.delete(id);
  }
  clear() {
    for (const draft of this.entries.values()) draft.discard();
    this.entries.clear();
  }
}
