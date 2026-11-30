import { useOxy } from '@oxy.so/services/ui/client';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator } from 'react-native';

import { VStack, toElement } from '@oxy.so/bloom-language';
import { emptyState } from '@/components/shell/AlloEmptyState';

export function ConversationAccessState({
  state,
  onRetry,
}: {
  state: 'checking' | 'blocked' | 'unavailable' | 'unsupported' | 'session-unverified';
  onRetry?: () => void;
}) {
  const { t } = useTranslation(undefined, { useSuspense: false });
  const { showBottomSheet } = useOxy();
  const unverified = state === 'session-unverified';
  const view = VStack(
    emptyState({
      art: 'unavailable',
      title: t(unverified ? 'session.unverified.title' : `supervision.${state}.title`),
      description: t(unverified ? 'session.unverified.body' : `supervision.${state}.body`),
      illustration: state === 'checking' ? <ActivityIndicator /> : undefined,
      action:
        state === 'unavailable' && onRetry
          ? { label: t('error.boundary.retry'), onPress: onRetry }
          : state === 'blocked'
            ? {
                label: t('supervision.review'),
                onPress: () => showBottomSheet?.({ screen: 'Supervision' }),
              }
            : undefined,
    }),
  )
    .padding('all', '2xl')
    .align('center')
    .justify('center')
    .spacing('xl')
    .grow()
    .accessibilityState({ busy: state === 'checking' });
  // An unverified session is announced as it appears; the other states are read when reached.
  return toElement(unverified ? view.role('alert').liveRegion('polite') : view);
}
