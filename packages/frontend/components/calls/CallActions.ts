import { createContext, useContext } from 'react';
import type { CallMode } from '@oxy.so/bloom/call-ui';

interface CallActions {
  active: boolean;
  start?: (id: string, mode: CallMode) => void;
}

// The full Allo app owns WebRTC. Web hosts supply a hand-off without loading it.
export const CallContext = createContext<CallActions>({ active: false });
export const useCalls = () => useContext(CallContext);
