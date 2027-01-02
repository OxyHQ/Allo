import { type ComponentRef, type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { Platform, View } from 'react-native';
import { OverlayRoot, isTopmostOverlayLayer, useOverlayLayerContext } from '@oxy.so/bloom/overlay';

type Props = { title: string; onBack: () => void; children: ReactNode };

/** Only the full screen covers the app. A minimised call must release Back,
 * the keyboard and the underlying conversation to their original owners. */
export function CallStage(props: Props) {
  return (
    <OverlayRoot modal onRequestClose={props.onBack}>
      <CallDialog {...props} />
    </OverlayRoot>
  );
}

function CallDialog({ title, onBack, children }: Props) {
  const host = useRef<ComponentRef<typeof View>>(null);
  const layer = useOverlayLayerContext();
  useLayoutEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const previous = document.activeElement;
    host.current?.focus();
    return () => {
      if (!(previous instanceof HTMLElement)) return;
      // The app becomes focusable when OverlayRoot releases its modal registration.
      requestAnimationFrame(() => {
        if (
          document.activeElement === document.body &&
          previous.isConnected &&
          !previous.closest('[inert]')
        ) {
          previous.focus({ preventScroll: true });
        }
      });
    };
  }, []);
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat)
        return;
      if (!isTopmostOverlayLayer(layer)) return;
      event.preventDefault();
      onBack();
    }
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [layer, onBack]);
  return (
    <View
      ref={host}
      className="flex-1"
      role="dialog"
      aria-modal
      accessibilityLabel={title}
      tabIndex={-1}
      onAccessibilityEscape={onBack}
    >
      {children}
    </View>
  );
}
