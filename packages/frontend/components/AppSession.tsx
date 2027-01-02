import { useMemo, type ReactNode } from 'react';
import { Platform } from 'react-native';
import { router } from 'expo-router';
import { useBackWithFallback } from '@oxy.so/bloom/panel-routing/expo-router';
import { ALLO_PLATFORM_URL, OXY_CLIENT_ID } from '../config';
import { AlloHostContext, type AlloDestination, type AlloNavigate } from '../lib/host';
import { chatPath } from '../lib/links';
import { channelLink } from '../lib/channels';
import { Calls } from './calls/Calls';
import { Push } from './Push';
import { Session, useChatClient } from './Session';

function appRoute(destination: AlloDestination) {
  switch (destination.screen) {
    case 'inbox':
      return '/' as const;
    case 'compose':
      return '/new' as const;
    case 'channels':
      return '/channels' as const;
    case 'settings':
      return '/settings' as const;
    case 'calls':
      return '/calls' as const;
    case 'conversation':
      return destination.messageId
        ? {
            pathname: '/c/[id]/[messageId]' as const,
            params: { id: destination.id, messageId: destination.messageId },
          }
        : chatPath(destination.id);
    case 'channel':
      return channelLink(destination.handle);
  }
}

const navigate: AlloNavigate = (destination, mode = 'push') => router[mode](appRoute(destination));
const host = {
  api: ALLO_PLATFORM_URL,
  clientId: OXY_CLIENT_ID,
  deviceName: Platform.OS === 'web' ? 'Allo Web' : 'Allo Android',
  administers: true,
  navigate,
  home: () => navigate({ screen: 'inbox' }, 'replace'),
};

function DeviceServices({ children }: { children: ReactNode }) {
  const chat = useChatClient();
  return (
    <>
      {chat ? <Push /> : null}
      <Calls chat={chat}>{children}</Calls>
    </>
  );
}

export function AppSession({ children }: { children: ReactNode }) {
  const backToChannels = useBackWithFallback('/channels');
  const value = useMemo(() => ({ ...host, backToChannels }), [backToChannels]);
  return (
    <AlloHostContext.Provider value={value}>
      <Session>
        <DeviceServices>{children}</DeviceServices>
      </Session>
    </AlloHostContext.Provider>
  );
}
