import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { readFoldersFor, writeFoldersFor, watchFolders } from '@/lib/chat/preferences';
import { readFolders, editFolders, type FolderAction, type Folders } from '@/lib/chat/mailbox';

type Controls = {
  folders: Folders;
  update: (action: FolderAction) => boolean;
  reset: () => void;
  drafts: Map<string, string>;
  failed: boolean;
};
const Context = createContext<Controls | null>(null);
export function useMailbox() {
  const value = useContext(Context);
  if (!value) throw new Error('missing_mailbox');
  return value;
}
export function Mailbox({ account, children }: { account?: string; children: ReactNode }) {
  const drafts = useRef(new Map<string, string>()).current;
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
      drafts.clear();
    };
  }, [account, drafts]);
  const update = useCallback(
    (action: FolderAction) => {
      if (!account) return false;
      try {
        const fresh = editFolders(readFolders(readFoldersFor(account)), action);
        writeFoldersFor(account, JSON.stringify(fresh));
        if (action.type === 'remove') drafts.delete(action.id);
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
    replace(readFolders(null));
    if (account)
      try {
        writeFoldersFor(account, null);
      } catch {
        fail(true);
      }
  }, [account, drafts]);
  return (
    <Context.Provider value={{ folders, update, reset, drafts, failed }}>
      {children}
    </Context.Provider>
  );
}
