import { EmptyState } from '@oxy.so/bloom/empty-state';
import { router } from 'expo-router';
import { useTranslation } from 'react-i18next';
export default function Missing() {
  const { t } = useTranslation();
  return (
    <EmptyState
      title={t('notFound.title')}
      description={t('notFound.description')}
      action={{ label: t('notFound.home'), onPress: () => router.replace('/') }}
    />
  );
}
