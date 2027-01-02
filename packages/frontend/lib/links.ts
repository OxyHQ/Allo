/** Links are invitations and drafts. Opening a link never submits a message. */
export function draft(value?: unknown) {
  if (typeof value !== 'string') return '';
  // An unpaired surrogate makes encodeURIComponent throw. Unicode mode
  // leaves complete pairs (including emoji at the length limit) intact.
  return Array.from(value.trim())
    .slice(0, 4096)
    .join('')
    .replace(/[\ud800-\udfff]/gu, '\uFFFD');
}
export function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
}
function trimmedId(value: unknown) {
  const id = typeof value === 'string' ? value.trim() : '';
  return validId(id) ? id : null;
}
function suggestedIds(values: readonly string[]) {
  return [...new Set(values.map(trimmedId).filter(validId))].slice(0, 20);
}
export function recipients(value?: unknown) {
  return typeof value === 'string' ? suggestedIds(value.split(',')) : [];
}
export function channelHandle(value: unknown) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/^@/, '');
  return /^[a-z0-9_]{3,32}$/.test(normalized) ? normalized : null;
}
export function conversationTarget(id: string) {
  const recipient = id.startsWith('pending:') ? id.slice(8) : id;
  return validId(recipient)
    ? { screen: 'conversation' as const, id: recipient }
    : { screen: 'inbox' as const };
}
export function chatPath(id: string, text?: string) {
  const target = conversationTarget(id);
  if (target.screen === 'inbox') return '/' as const;
  const recipient = target.id;
  const message = draft(text);
  return {
    pathname: '/c/[id]' as const,
    params: { id: recipient, ...(message ? { text: message } : {}) },
  };
}
export function notificationLink(data: Record<string, unknown>) {
  const { kind, postId, conversationId, eventId } = data;
  if (kind === 'channel_post') {
    const handle = channelHandle(data.handle);
    if (!handle || !validId(postId)) return null;
    return { pathname: '/ch/[handle]/[postId]' as const, params: { handle, postId } };
  }
  if (!validId(conversationId)) return null;
  if (validId(eventId)) {
    return {
      pathname: '/c/[id]/[messageId]' as const,
      params: { id: conversationId, messageId: eventId },
    };
  }
  return chatPath(conversationId);
}

function pair(path: string) {
  return { web: 'https://allo.you/' + path, app: 'allo://' + path };
}
export const inboxLinks = pair('');
export function directLinks(id?: string | null, text?: string) {
  const account = trimmedId(id);
  if (!account) return null;
  const message = draft(text);
  return pair('c/' + account + (message ? '?text=' + encodeURIComponent(message) : ''));
}
// A call link selects the mode on the first-party site. Opening a URL must
// never start media capture or ring anyone.
export function callLinks(conversationId: string, mode: 'voice' | 'video') {
  const id = trimmedId(conversationId);
  if (!id || (mode !== 'voice' && mode !== 'video')) return null;
  return pair(`c/${id}?call=${mode}`);
}

export function shareLinks(text: string, ids: readonly string[] = []) {
  const message = draft(text);
  if (!message) return null;
  const to = suggestedIds(ids);
  return pair(
    'share?text=' + encodeURIComponent(message) + (to.length ? '&to=' + to.join(',') : ''),
  );
}

export function messageLinks(conversationId: string, eventId: string) {
  const conversation = trimmedId(conversationId);
  const event = trimmedId(eventId);
  return conversation && event ? pair('c/' + conversation + '/' + event) : null;
}
export function channelLinks(handle?: string, postId?: string) {
  const channel = channelHandle(handle);
  if (!channel) return null;
  if (postId === undefined) return pair('ch/' + channel);
  const post = trimmedId(postId);
  // Public documents are served for post IDs of 8–64 characters.
  return post && post.length >= 8 && post.length <= 64 ? pair('ch/' + channel + '/' + post) : null;
}
