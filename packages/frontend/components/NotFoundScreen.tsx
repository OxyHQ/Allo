import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { VStack } from '@oxy.so/bloom-language';
import { emptyState } from '@/components/shell/AlloEmptyState';
import { screen } from '@oxy.so/bloom-language/router';

/** A path that names nothing: say so, and offer the way back and the way home. */
export default screen(function NotFoundScreen() {
  const router = useRouter();
  const { t } = useTranslation();

  return VStack(
    emptyState({
      art: 'notFound',
      title: t('notFound.title'),
      description: t('notFound.description'),
      action: { label: t('notFound.goHome'), onPress: () => router.replace('/') },
      secondaryAction: router.canGoBack()
        ? { label: t('notFound.goBack'), onPress: () => router.back() }
        : undefined,
    }),
  )
    .justify('center')
    .grow()
    .header(false)
    .screenScroll('none');
});
