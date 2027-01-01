import { getRandomValues } from 'expo-crypto';
export function randomBytes(length: number) {
  return getRandomValues(new Uint8Array(length));
}
