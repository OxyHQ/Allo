import { requireNativeModule } from 'expo-modules-core';
interface Preferences {
  readFolders(account: string): string | null;
  writeFolders(account: string, value: string | null): void;
  readEffects(): string | null;
  writeEffects(value: string): void;
}
function preferences() {
  return requireNativeModule<Preferences>('AlloEngine');
}
export function readFoldersFor(account: string) {
  return preferences().readFolders(account);
}
export function writeFoldersFor(account: string, value: string | null) {
  preferences().writeFolders(account, value);
}
export function watchFolders(_account: string, _listener: () => void) {
  return () => {};
}
export function readEffects() {
  return preferences().readEffects();
}
export function writeEffects(value: string) {
  preferences().writeEffects(value);
}
