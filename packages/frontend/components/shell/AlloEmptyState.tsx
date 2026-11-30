import { Embed } from '@oxy.so/bloom-language';
import { EmptyState, type EmptyStateProps } from '@oxy.so/bloom/empty-state';
import { IllustrationSlot, lazyIllustration } from '@/assets/illustrations/ThemedIllustration';

const artwork = {
  chats: lazyIllustration(() => import('@/assets/illustrations/chats.svg.json')),
  calls: lazyIllustration(() => import('@/assets/illustrations/calls.svg.json')),
  search: lazyIllustration(() => import('@/assets/illustrations/search.svg.json')),
  media: lazyIllustration(() => import('@/assets/illustrations/media.svg.json')),
  unavailable: lazyIllustration(() => import('@/assets/illustrations/unavailable.svg.json')),
  notFound: lazyIllustration(() => import('@/assets/illustrations/notFound.svg.json')),
};

type Props = EmptyStateProps & { art?: keyof typeof artwork };

export function AlloEmptyState({ art = 'chats', illustration, variant, ...props }: Props) {
  return (
    <EmptyState
      {...props}
      variant={variant}
      illustration={
        illustration ?? (
          <IllustrationSlot art={artwork[art]} size={variant === 'compact' ? 76 : 120} />
        )
      }
    />
  );
}

/** Pass the same Bloom component to a Bloom Language layout or list slot. */
export function emptyState(props: Props) {
  return Embed(<AlloEmptyState {...props} />);
}
