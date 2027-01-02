import { useCallback, useLayoutEffect, useRef } from 'react';
import type { FlatList, FlatListProps } from 'react-native';

// Center an explicit request once, even if the item arrives after the route.
// Inverted lists reindex history on every delivery. A change of index alone
// must never take the reader back to an already visited link, pin or result.
export function useTurnFocus<T>(
  rows: readonly T[],
  target: string | undefined,
  id: (row: T) => string,
  repeat = 0,
) {
  const timeline = useRef<FlatList<T>>(null);
  const index = target ? rows.findIndex((row) => id(row) === target) : -1;
  const request = index < 0 ? undefined : JSON.stringify([target, repeat]);
  const pending = useRef<{ request: string; frame?: number; missing?: boolean }>(undefined);
  const destination = useRef({ index, request });
  useLayoutEffect(() => {
    destination.current = { index, request };
  }, [index, request]);

  // An estimate can land short when photos or date breaks change row heights.
  // Retry after the virtualized list measures another batch, not on a timer.
  const onContentSizeChange = useCallback(() => {
    const jump = pending.current;
    if (!jump || jump.frame !== undefined) return;
    jump.frame = requestAnimationFrame(() => {
      jump.frame = undefined;
      const current = destination.current;
      if (pending.current !== jump || jump.request !== current.request || !timeline.current) return;
      jump.missing = false;
      timeline.current.scrollToIndex({ index: current.index, animated: false, viewPosition: 0.5 });
      // FlatList reports an unmeasured cell synchronously via the failure callback.
      if (!jump.missing) pending.current = undefined;
    });
  }, []);

  useLayoutEffect(() => {
    if (!request) return;
    pending.current = { request };
    onContentSizeChange();
    return () => {
      if (pending.current?.frame !== undefined) cancelAnimationFrame(pending.current.frame);
      pending.current = undefined;
    };
  }, [request, onContentSizeChange]);

  const onScrollToIndexFailed: NonNullable<FlatListProps<T>['onScrollToIndexFailed']> = (
    failure,
  ) => {
    const jump = pending.current;
    if (!jump || jump.request !== request || index !== failure.index) return;
    jump.missing = true;
    if (failure.averageItemLength > 0)
      timeline.current?.scrollToOffset({
        offset: failure.averageItemLength * index,
        animated: false,
      });
  };
  return { timeline, onScrollToIndexFailed, onContentSizeChange };
}
