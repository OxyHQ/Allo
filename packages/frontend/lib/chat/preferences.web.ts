export function readFoldersFor(account: string) {
  return localStorage.getItem('bloom.kv:allo.inbox.folders:' + account);
}
export function writeFoldersFor(account: string, value: string | null) {
  const key = 'bloom.kv:allo.inbox.folders:' + account;
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}
export function watchFolders(account: string, listener: () => void) {
  const receive = (event: StorageEvent) => {
    if (
      event.storageArea === localStorage &&
      event.key === 'bloom.kv:allo.inbox.folders:' + account
    )
      listener();
  };
  window.addEventListener('storage', receive);
  return () => window.removeEventListener('storage', receive);
}
export function readEffects() {
  return localStorage.getItem('bloom.kv:allo.media:sounds');
}
export function writeEffects(value: string) {
  localStorage.setItem('bloom.kv:allo.media:sounds', value);
}
