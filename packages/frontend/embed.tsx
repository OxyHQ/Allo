// The SDK imports the same wire schemas as ESM. Match their Zod export
// condition and use static parsers on hosts with Trusted Types enabled.
import { config } from 'zod';
import { useMemo, type ReactNode } from 'react';
import { useOxy } from '@oxy.so/services/ui/client';
import { I18nextProvider } from 'react-i18next';
import { ALLO_PUBLIC_ORIGIN } from './config';
import { AlloHostContext, type AlloNavigate } from './lib/host';
import { createChatTranslations } from './lib/translations';
import { CallContext } from './components/calls/CallActions';
import { Session } from './components/Session';

config({ jitless: true });

export type { AlloDestination, AlloNavigate } from './lib/host';
export {
  AlloInboxScreen,
  AlloConversationScreen,
  AlloComposeScreen,
} from './components/ChatScreens';
export { ChannelScreen as AlloChannelScreen } from './components/ChannelScreen';

export interface AlloChatProviderProps {
  /** Human-readable label in the account's device list. */
  deviceName: string;
  language: string;
  navigate: AlloNavigate;
  onClose?: () => void;
  onCall?: (conversationId: string, mode: 'voice' | 'video') => void;
  children: ReactNode;
}

/** Mount once around the web chat routes, under the host's existing Bloom and Oxy providers.
 * The active Oxy account and app assertion are never supplied through navigation parameters. */
export function AlloChatProvider({
  deviceName,
  language,
  navigate,
  onClose,
  onCall,
  children,
}: AlloChatProviderProps) {
  const { clientId } = useOxy();
  const translations = useMemo(() => createChatTranslations(language), [language]);
  const actions = useMemo(() => ({ active: false, start: onCall }), [onCall]);
  const host = useMemo(() => {
    if (!clientId) throw new Error('Allo chat requires an OxyProvider with a client ID');
    const home = () => navigate({ screen: 'inbox' }, 'replace');
    return {
      clientId,
      api: ALLO_PUBLIC_ORIGIN,
      deviceName,
      administers: false,
      navigate,
      home,
      close: onClose,
      backToChannels: home,
    };
  }, [clientId, deviceName, navigate, onClose]);

  return (
    <AlloHostContext.Provider value={host}>
      <I18nextProvider i18n={translations}>
        <CallContext.Provider value={actions}>
          <Session>{children}</Session>
        </CallContext.Provider>
      </I18nextProvider>
    </AlloHostContext.Provider>
  );
}
