import { useScreenVisible } from '@oxy.so/bloom/screen';
import { useEffect, useEffectEvent } from 'react';
import { Platform } from 'react-native';
import { useHardwareBack } from '@oxy.so/bloom/overlay/back';
import { useModalOverlayActive } from '@oxy.so/bloom/overlay';

// Esc and Android Back dismiss the innermost active chat tool. Leave an
// open sheet, gallery or menu and the regular route stack to their owners.
export function useChatBack(action?: () => void) {
  const modal = useModalOverlayActive();
  const visible = useScreenVisible();
  const active = Boolean(action && visible && !modal);
  useHardwareBack(active ? action : undefined);
  const invoke = useEffectEvent(() => action?.());
  useEffect(() => {
    if (Platform.OS !== 'web' || !active) return;
    const handle = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat)
        return;
      event.preventDefault();
      invoke();
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [active]);
}
