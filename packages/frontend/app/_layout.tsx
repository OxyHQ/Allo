import '../lib/configureSchemas';
import '@oxy.so/core';
import 'react-native-url-polyfill/auto';
import 'react-native-reanimated';
import '../styles/global.css';
import { BloomProvider } from '@oxy.so/bloom/provider';
import { ConnectionStatusToasts } from '@oxy.so/bloom/connection-status';
import { OverlayInertBoundary, PortalOutlet, PortalProvider } from '@oxy.so/bloom/portal';
import { SurfaceHost } from '@oxy.so/bloom/surfaces';
import { useBackWithFallback } from '@oxy.so/bloom/panel-routing/expo-router';
import { preventNativeSplashAutoHide, useHideNativeSplashWhenReady } from '@oxy.so/expo-splash';
import { OxyProvider, useAccountTheme, useOxy } from '@oxy.so/services/ui/client';
import { Slot } from 'expo-router';
import { I18nextProvider, useTranslation } from 'react-i18next';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import {
  SafeAreaProvider,
  SafeAreaView,
  initialWindowMetrics,
} from 'react-native-safe-area-context';
import { useTheme } from '@oxy.so/bloom/theme';
import { AppSession } from '@/components/AppSession';
import { OXY_CLIENT_ID } from '@/config';
import i18n, { languages, setLanguage } from '@/lib/i18n';
import { oxyServices } from '@/lib/oxy';
import { DEFAULT_COLOR_PRESET, THEME_STORAGE, THEME_PERSIST_KEY } from '@/lib/theme';

preventNativeSplashAutoHide();
function resolveImage(ref: string, variant?: string) {
  return ref ? oxyServices.assets.renderUrl(ref, variant ?? 'thumb') : undefined;
}
const language = { supportedLocales: languages, fallbackLocale: 'en-US', onChange: setLanguage };

function Routes() {
  const theme = useTheme();
  const { user, isAuthResolved } = useOxy();
  useAccountTheme();
  useHideNativeSplashWhenReady(isAuthResolved);
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <AppSession key={user?.id ?? 'guest'}>
        <PortalProvider>
          <OverlayInertBoundary>
            <Slot />
          </OverlayInertBoundary>
          <SurfaceHost />
          <ConnectionStatusToasts />
          <PortalOutlet />
        </PortalProvider>
      </AppSession>
    </SafeAreaView>
  );
}
export default function Layout() {
  const { i18n: locale } = useTranslation();
  const back = useBackWithFallback('/');
  return (
    <BloomProvider
      back={back}
      fonts
      defaultMode="system"
      defaultColorPreset={DEFAULT_COLOR_PRESET}
      persistKey={THEME_PERSIST_KEY}
      storage={THEME_STORAGE}
      imageResolver={resolveImage}
      locale={locale.language}
    >
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <GestureHandlerRootView style={{ flex: 1 }}>
          <OxyProvider oxyServices={oxyServices} clientId={OXY_CLIENT_ID} language={language}>
            <I18nextProvider i18n={i18n}>
              <Routes />
            </I18nextProvider>
          </OxyProvider>
        </GestureHandlerRootView>
      </SafeAreaProvider>
    </BloomProvider>
  );
}
