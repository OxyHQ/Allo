/** The tokenizer only identifies spans. Never resolve a sender's URL until it is activated. */
export function messageURL(text: string, preceding?: string): URL | undefined {
  if (preceding && !/[\s([<{"'“]/.test(preceding)) return;
  const value = /^www\./i.test(text) ? `https://${text}` : text;
  if (
    !/^https?:\/\/[^/?#]/i.test(value) ||
    /[\\\s<>"“”\p{Cc}\p{Bidi_Control}]/u.test(value) ||
    /^https?:\/\/[^/?#]*@/i.test(value)
  )
    return;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url;
  } catch {
    // Invalid URLs remain ordinary text.
  }
}

export function messageHref(text: string, preceding?: string) {
  return messageURL(text, preceding)?.href;
}
