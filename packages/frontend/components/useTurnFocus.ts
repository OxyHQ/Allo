import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { FlatList, FlatListProps } from 'react-native';

// Center an explicit request once, even if the item arrives after the route.
// Inverted lists reindex their entire history when a new message lands.
// That must not trigger another jump after the reader has moved away.
export function useTurnFocus<T>(
  rows: readonly T[],
  target: string | undefined,
  id: (row: T) => string,
  repeat = 0,
) {
  const timeline = useRef<FlatList<T>>(null);
  const index = target ? rows.findIndex((row) => id(row) === target) : -1;
  const request = index < 0 ? undefined : JSON.stringify([target, repeat]);
  const pending = useRef<{ request: string; attempts: number; frame: number }>(undefined);
  const destination = useRef({ index, request });
  useLayoutEffect(() => {
    destination.current = { index, request };
  }, [index, request]);
  const center = useCallback(() => {
    const current = destination.current;
    if (current.index < 0 || pending.current?.request !== current.request) return;
    timeline.current?.scrollToIndex({ index: current.index, animated: false, viewPosition: 0.5 });
  }, []);

  useEffect(() => {
    if (!request) return;
    const jump = { request, attempts: 0, frame: requestAnimationFrame(center) };
    pending.current = jump;
    return () => {
      cancelAnimationFrame(jump.frame);
      pending.current = undefined;
    };
  }, [request, center]);

  const onScrollToIndexFailed: NonNullable<FlatListProps<T>['onScrollToIndexFailed']> = (
    failure,
  ) => {
    const jump = pending.current;
    if (!jump || jump.request !== request || index !== failure.index || jump.attempts++ >= 4)
      return;
    timeline.current?.scrollToOffset({
      offset: failure.averageItemLength * index,
      animated: false,
    });
    jump.frame = requestAnimationFrame(center);
  };
  return { timeline, onScrollToIndexFailed };
}
