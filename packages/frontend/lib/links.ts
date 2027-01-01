/** Links are invitations and drafts. Opening a link never submits a message. */
export function draft(value?: unknown) {
  return typeof value === 'string' ? Array.from(value.trim()).slice(0, 4096).join('') : '';
}
export function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
}
export function recipients(value?: unknown) {
  if (typeof value !== 'string') return [];
  return [
    ...new Set(
      value
        .split(',')
        .map((id) => id.trim())
        .filter(validId),
    ),
  ].slice(0, 20);
}
export function chatPath(id: string, text?: string) {
  const recipient = id.startsWith('pending:') ? id.slice(8) : id;
  if (!validId(recipient)) return '/' as const;
  const message = draft(text);
  return {
    pathname: '/c/[id]' as const,
    params: { id: recipient, ...(message ? { text: message } : {}) },
  };
}
export function notificationLink(data: Record<string, unknown>) {
  const { kind, handle, postId, conversationId, eventId } = data;
  if (kind === 'channel_post' && validId(handle) && validId(postId)) {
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
export function directLinks(id: string, text?: string) {
  const account = id.trim();
  if (!validId(account)) return null;
  const message = draft(text);
  return pair('c/' + account + (message ? '?text=' + encodeURIComponent(message) : ''));
}
export function shareLinks(text: string, ids: readonly string[] = []) {
  const message = draft(text);
  if (!message) return null;
  const to = Array.from(new Set(ids.map((id) => id.trim()).filter(validId))).slice(0, 20);
  return pair(
    'share?text=' + encodeURIComponent(message) + (to.length ? '&to=' + to.join(',') : ''),
  );
}
