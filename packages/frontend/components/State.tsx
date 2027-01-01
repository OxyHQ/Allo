import type { ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '@oxy.so/bloom/page-header';
import { EmptyState } from '@oxy.so/bloom/empty-state';
import { Text } from '@oxy.so/bloom/typography';
import { useTheme } from '@oxy.so/bloom/theme';
import { router } from 'expo-router';

export function home() {
  router.replace('/');
}
export function Page({
  title,
  onBack = home,
  children,
  actions,
}: {
  title: string;
  onBack?: () => void;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <View className="mx-auto w-full max-w-[780px] flex-1">
      <PageHeader safeArea={false} title={title} onBack={onBack} actions={actions} />
      {children}
    </View>
  );
}
export function Notice({ message }: { message: string }) {
  const { t } = useTranslation();
  const theme = useTheme();
  return message ? (
    <View className="px-4 py-2">
      <Text
        accessibilityRole="alert"
        variant="body-regular"
        style={{ color: theme.colors.textSecondary }}
      >
        {t(message)}
      </Text>
    </View>
  ) : null;
}
export function Failure({ message, retry }: { message: string; retry: () => void }) {
  const { t } = useTranslation();
  return <EmptyState title={t(message)} action={{ label: t('allo.send.retry'), onPress: retry }} />;
}
