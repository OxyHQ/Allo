import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { readFoldersFor, writeFoldersFor, watchFolders } from '@/lib/chat/preferences';
import { readFolders, editFolders, type FolderAction, type Folders } from '@/lib/chat/mailbox';

import { Drafts } from '@/lib/chat/drafts';
import { releaseLocal } from '@/lib/files/transfer';

type Controls = {
  folders: Folders;
  update: (action: FolderAction | FolderAction[]) => boolean;
  reset: () => void;
  drafts: Drafts;
  recent: string[];
  folder: string;
  setFolder: (folder: string) => void;
  query: string;
  search: (query: string) => void;
  failed: boolean;
};
const Context = createContext<Controls | null>(null);
export function useMailbox() {
  const value = useContext(Context);
  if (!value) throw new Error('missing_mailbox');
  return value;
}
export function Mailbox({ account, children }: { account?: string; children: ReactNode }) {
  const [drafts] = useState(() => new Drafts(releaseLocal));
  const [recent] = useState<string[]>([]);
  const [folder, setFolder] = useState('all');
  const [query, search] = useState('');
  const [failed, fail] = useState(false);
  const [folders, replace] = useState(() => {
    try {
      return readFolders(account ? readFoldersFor(account) : null);
    } catch {
      return readFolders(null);
    }
  });
  useEffect(() => {
    if (!account) return;
    const read = () => {
      try {
        replace(readFolders(readFoldersFor(account)));
        fail(false);
      } catch {
        fail(true);
      }
    };
    read();
    const unwatch = watchFolders(account, read);
    return () => {
      unwatch();
      recent.length = 0;
      drafts.clear();
    };
  }, [account, drafts, recent]);
  const update = useCallback(
    (action: FolderAction | FolderAction[]) => {
      if (!account) return false;
      try {
        const changes = Array.isArray(action) ? action : [action];
        const fresh = changes.reduce(editFolders, readFolders(readFoldersFor(account)));
        writeFoldersFor(account, JSON.stringify(fresh));
        for (const change of changes) if (change.type === 'remove') drafts.delete(change.id);
        replace(fresh);
        fail(false);
        return true;
      } catch {
        fail(true);
        return false;
      }
    },
    [account, drafts],
  );
  const reset = useCallback(() => {
    drafts.clear();
    recent.length = 0;
    setFolder('all');
    search('');
    replace(readFolders(null));
    if (account)
      try {
        writeFoldersFor(account, null);
      } catch {
        fail(true);
      }
  }, [account, drafts, recent]);
  return (
    <Context.Provider
      value={{ folders, update, reset, drafts, recent, failed, folder, setFolder, query, search }}
    >
      {children}
    </Context.Provider>
  );
}
