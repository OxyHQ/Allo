import type { AppState, AppStateStatus } from 'react-native';
import type { CallView } from './service';

type CameraView = Pick<CallView, 'id' | 'phase' | 'mode' | 'outgoing' | 'cameraOn'>;
type Runtime = {
  current(): CameraView | null;
  subscribe(listener: () => void): () => void;
  service: { setCameraEnabled(enabled: boolean): Promise<void> };
};
type Lifecycle = {
  currentState: typeof AppState.currentState;
  addEventListener(event: 'change', update: (state: AppStateStatus) => void): { remove(): void };
};

/** Scoped to a signed-in call client. A camera turned off by the OS transition
 * stays off until a foreground gesture. The draggable in-app preview and a
 * temporary permission prompt do not send the application to background. */
export function watchCallCamera(runtime: Runtime, app: Lifecycle | undefined, fail: () => void) {
  let stopped = false;
  let background = app?.currentState === 'background';
  let opening: { interrupted: boolean } | undefined;
  let paused: string | undefined;
  let disabling: { id: string; changed: boolean } | undefined;

  function video() {
    if (stopped) return;
    const view = runtime.current();
    if (view?.mode !== 'video' || view.phase === 'ended') return;
    if (view.phase === 'ringing' && !view.outgoing) return;
    return view;
  }

  function reconcile() {
    const view = video();
    if (!view) return;
    // A call can acquire its ID *after* a quick background and return.
    if (background || opening?.interrupted) paused = view.id;
    opening = undefined;
    if (paused !== view.id || !view.cameraOn) return;
    // The service publishes before its promise settles. A pending enable can
    // land in that gap. Check the current snapshot after the write completes.
    if (disabling?.id === view.id) {
      disabling.changed = true;
      return;
    }
    const command = { id: view.id, changed: false };
    disabling = command;
    void runtime.service.setCameraEnabled(false).then(
      () => {
        if (disabling !== command) return;
        disabling = undefined;
        if (command.changed && video()?.id === command.id) reconcile();
      },
      () => {
        if (disabling === command) disabling = undefined;
        if (video()?.id === command.id) fail();
      },
    );
  }

  const unwatch = app && runtime.subscribe(reconcile);
  const listener = app?.addEventListener('change', (state) => {
    if (state === 'active') background = false;
    if (state !== 'background') return;
    background = true;
    if (opening) opening.interrupted = true;
    reconcile();
  });
  if (background) reconcile();

  return {
    async begin(run: () => Promise<unknown>) {
      if (stopped || background || opening) return;
      const attempt = { interrupted: false };
      opening = attempt;
      try {
        await run();
      } finally {
        if (opening === attempt) opening = undefined;
      }
    },
    change(id: string, on: boolean) {
      if (video()?.id !== id || (on && (background || disabling?.id === id))) return;
      if (on) paused = undefined;
      void runtime.service.setCameraEnabled(on).catch(() => {
        if (video()?.id === id) fail();
      });
    },
    stop() {
      stopped = true;
      listener?.remove();
      unwatch?.();
    },
  };
}
