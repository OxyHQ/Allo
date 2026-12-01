import { IllustrationSlot, lazyIllustration } from './ThemedIllustration';

const artwork = {
  chats: lazyIllustration(() => import('./chats.svg.json')),
  calls: lazyIllustration(() => import('./calls.svg.json')),
  search: lazyIllustration(() => import('./search.svg.json')),
  media: lazyIllustration(() => import('./media.svg.json')),
  unavailable: lazyIllustration(() => import('./unavailable.svg.json')),
  notFound: lazyIllustration(() => import('./notFound.svg.json')),
};

export type EmptyArtwork = keyof typeof artwork;
export type ArtworkProps = { art: EmptyArtwork; size: number };

export function EmptyStateArtwork({ art, size }: ArtworkProps) {
  return <IllustrationSlot art={artwork[art]} size={size} />;
}
