export function randomBytes(length: number) {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}
