// The sender controls the filename and MIME type. Open only raster media
// inline. Other content is exported as a download after a user gesture.
export function safeName(value: string) {
  return (
    value
      .replace(/[^\p{Letter}\p{Number}() ._-]/gu, '_')
      .replace(/^[. ]+/, '')
      .slice(0, 128) || 'attachment.bin'
  );
}
export function previewable(mime: string) {
  return /^image\/(?:jpeg|png|webp|gif|avif)$/i.test(mime);
}
