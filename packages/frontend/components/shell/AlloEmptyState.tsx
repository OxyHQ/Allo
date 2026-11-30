import { Embed } from '@oxy.so/bloom-language';
import { EmptyState, type EmptyStateProps } from '@oxy.so/bloom/empty-state';
import { type EmptyArtwork, EmptyStateArtwork } from '@/assets/illustrations/EmptyStateArtwork';

type Props = EmptyStateProps & { art?: EmptyArtwork };

export function AlloEmptyState({ art = 'chats', illustration, variant, ...props }: Props) {
  return (
    <EmptyState
      {...props}
      variant={variant}
      illustration={
        illustration ?? (
          <EmptyStateArtwork key={art} art={art} size={variant === 'compact' ? 76 : 120} />
        )
      }
    />
  );
}

/** Pass the same Bloom component to a Bloom Language layout or list slot. */
export function emptyState(props: Props) {
  return Embed(<AlloEmptyState {...props} />);
}
