import mark from '../assets/images/allo-mark.png';
import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Platform, View, Image } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useOxy, useAppAssertion, OxySignInButton } from '@oxy.so/services/ui/client';
import { Text } from '@oxy.so/bloom/typography';
import { Button } from '@oxy.so/bloom/button';
import { List } from '@oxy.so/bloom/list';
import { ScrollArea } from '@oxy.so/bloom/layout';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { useTheme } from '@oxy.so/bloom/theme';
import { RiBroadcastLine } from '@oxy.so/bloom/icons/RiBroadcastLine';
import { useAlloHost } from '../lib/host';
import { AlloChat, initialSnapshot } from '@/lib/chat/chat';
import { createInstallation } from '@/lib/chat/installation';
import { Mailbox } from './Mailbox';
import { Effects } from './Effects';
import { Page } from './State';
const Context = createContext<AlloChat | null>(null);
const emptySubscribe = () => () => {};
const empty = () => initialSnapshot;
export function useChatClient() {
  return useContext(Context);
}

export function useChats() {
  const chat = useChatClient();
  const state = useSyncExternalStore(
    chat?.subscribe ?? emptySubscribe,
    chat?.getSnapshot ?? empty,
    empty,
  );
  return { chat, state };
}

export function Session({ children }: { children: ReactNode }) {
  const { user, activeSessionId, canUsePrivateApi, oxyServices } = useOxy();
  const { api, clientId, deviceName } = useAlloHost();
  const { getAppAssertion } = useAppAssertion();
  const account = canUsePrivateApi ? user?.id : undefined;
  const key = account ? JSON.stringify([account, activeSessionId, clientId, api]) : '';
  const [session, setSession] = useState<{
    key: string;
    oxyServices: typeof oxyServices;
    chat: AlloChat | null;
  }>();
  useEffect(() => {
    if (!account) return;
    let live = true;
    const current = () => live && oxyServices.session.userId === account;
    let chat: AlloChat;
    try {
      chat = new AlloChat(
        {
          account,
          api,
          platform: Platform.OS === 'web' ? 'web' : 'android',
          name: deviceName,
          clientId,
          token: async () => (current() ? oxyServices.session.accessToken : null),
          appAssertion: async () => {
            if (!current()) return null;
            const assertion = await getAppAssertion();
            return current() ? assertion : null;
          },
        },
        createInstallation(account),
      );
    } catch {
      setSession({ key, oxyServices, chat: null });
      return;
    }
    setSession({ key, oxyServices, chat });
    void chat.start().catch(() => console.warn('Allo could not start this device'));
    return () => {
      live = false;
      void chat.stop().catch(() => console.warn('Allo could not close this session'));
    };
  }, [account, api, clientId, deviceName, getAppAssertion, key, oxyServices]);
  const current = session?.key === key && session.oxyServices === oxyServices ? session.chat : null;
  return (
    <Mailbox key={key} account={account}>
      <Context.Provider value={current}>
        {current ? <Effects chat={current} /> : null}
        {children}
      </Context.Provider>
    </Mailbox>
  );
}
export function Invitation() {
  const { navigate, close } = useAlloHost();
  const { t } = useTranslation();
  const theme = useTheme();
  return (
    <ScrollArea style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
      <View className="grow items-center justify-center gap-6 px-6 py-8">
        <View className="w-full max-w-[420px] items-center gap-4">
          <Image
            accessibilityIgnoresInvertColors
            resizeMode="contain"
            style={{ width: 80, height: 80 }}
            className="rounded-2xl"
            source={mark}
          />
          <Text
            accessibilityRole="header"
            variant="title-1-semibold"
            style={{ textAlign: 'center' }}
          >
            {t('auth.title')}
          </Text>
          <Text
            variant="body-regular"
            style={{ textAlign: 'center', color: theme.colors.textSecondary }}
          >
            {t('auth.description')}
          </Text>
          <OxySignInButton fullWidth />
          <Button
            appearance="plain"
            icon={RiBroadcastLine}
            onPress={() => navigate({ screen: 'channels' })}
          >
            {t('tabs.channels')}
          </Button>
        </View>
        {!close ? (
          <View className="flex-row gap-2">
            <Button appearance="plain" href="https://mention.org/">
              {t('footer.mention')}
            </Button>
            <Button appearance="plain" href="https://oxy.so/">
              {t('footer.builtByOxy')}
            </Button>
          </View>
        ) : null}
      </View>
    </ScrollArea>
  );
}
export function Gate({ children }: { children: ReactNode }) {
  const { isAuthResolved, user, isPrivateApiPending } = useOxy();
  const { navigate, close } = useAlloHost();
  const { chat, state } = useChats();
  const { t } = useTranslation();
  const fallback = (body: ReactNode) =>
    close ? (
      <Page title={t('tabs.chats')} onBack={close}>
        {body}
      </Page>
    ) : (
      body
    );
  if (!isAuthResolved || isPrivateApiPending) return fallback(<List loading />);
  if (!user) return fallback(<Invitation />);
  if (!chat || state.phase === 'unavailable' || state.phase === 'revoked')
    return fallback(
      <EmptyState
        title={t('allo.chats.unavailable')}
        description={t('allo.chats.unavailableHint')}
        action={
          chat && state.phase === 'unavailable'
            ? {
                label: t('allo.send.retry'),
                onPress: () => void chat.start().catch(() => console.warn('Allo retry failed')),
              }
            : undefined
        }
        secondaryAction={{
          label: t('settings.title'),
          onPress: () => navigate({ screen: 'settings' }),
        }}
      />,
    );
  if (state.phase === 'starting') return fallback(<List loading />);
  return children;
}
