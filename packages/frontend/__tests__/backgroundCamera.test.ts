import { describe, expect, it } from 'bun:test';
import type { AppStateStatus } from 'react-native';
import { watchCallCamera } from '../lib/calls/backgroundCamera';
import type { CallView } from '../lib/calls/service';

type View = Pick<CallView, 'id' | 'mode' | 'phase' | 'cameraOn' | 'outgoing'>;
const video: View = { id: 'A', mode: 'video', phase: 'active', cameraOn: true, outgoing: true };
const settle = () => new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));

function client(view: View | null, initial: AppStateStatus | 'web' = 'active') {
  const commands: [string | undefined, boolean][] = [];
  let next: Promise<void> | undefined;
  let failures = 0;
  const listeners = new Set<() => void>();
  const events = new Set<(status: AppStateStatus) => void>();
  const publish = (current: View | null) => {
    view = current;
    for (const listener of listeners) listener();
  };
  const runtime = {
    current: () => view,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    service: {
      async setCameraEnabled(on: boolean) {
        const id = view?.id;
        commands.push([id, on]);
        const pending = next;
        next = undefined;
        if (pending) await pending;
        if (view && view.id === id) publish({ ...view, cameraOn: on });
      },
    },
  };
  const camera = watchCallCamera(
    runtime,
    initial === 'web'
      ? undefined
      : {
          currentState: initial,
          addEventListener(_, update) {
            events.add(update);
            return { remove: () => events.delete(update) };
          },
        },
    () => {
      failures++;
    },
  );
  return {
    camera,
    commands,
    publish,
    subscribers: () => listeners.size + events.size,
    failures: () => failures,
    background(status: AppStateStatus) {
      for (const event of events) event(status);
    },
    delayChange() {
      const gate = Promise.withResolvers<void>();
      next = gate.promise;
      return gate;
    },
  };
}

describe('native background camera', () => {
  it('ignores interruptions, disables once on background and waits for the owner to resume', async () => {
    const c = client(video);
    c.background('inactive');
    c.background('active');
    expect(c.commands).toEqual([]);
    c.background('background');
    c.background('background');
    c.camera.change('A', true);
    await settle();
    c.background('inactive');
    c.camera.change('A', true);
    c.background('active');
    c.camera.change('old', true);
    expect(c.commands).toEqual([['A', false]]);
    c.camera.change('A', true);
    expect(c.commands).toEqual([
      ['A', false],
      ['A', true],
    ]);
    c.camera.stop();
    expect(c.subscribers()).toBe(0);
  });

  it('protects an outgoing start and an answer still waiting for the service after returning', async () => {
    for (const outgoing of [true, false]) {
      const ringing: View = { ...video, phase: 'ringing', outgoing };
      const c = client(outgoing ? null : ringing);
      const gate = Promise.withResolvers<void>();
      const attempt = c.camera.begin(async () => {
        await gate.promise;
        c.publish(outgoing ? ringing : { ...ringing, phase: 'connecting' });
      });
      c.background('background');
      c.background('active');
      expect(c.commands).toEqual([]);
      gate.resolve();
      await attempt;
      await settle();
      expect(c.commands).toEqual([['A', false]]);
      c.publish({ ...video, id: 'B' });
      expect(c.commands).toHaveLength(1);
      c.camera.stop();
    }
  });

  it('catches a late camera enable and a reconnected view until explicitly resumed', async () => {
    const c = client({ ...video, cameraOn: false });
    const gate = c.delayChange();
    c.camera.change('A', true);
    c.background('background');
    c.background('active');
    gate.resolve();
    await settle();
    await settle();
    expect(c.commands).toEqual([
      ['A', true],
      ['A', false],
    ]);
    c.publish({ ...video, phase: 'connecting' });
    expect(c.commands.at(-1)).toEqual(['A', false]);
    expect(c.commands).toHaveLength(3);
    c.camera.stop();
  });

  it('catches a late enable published before the previous disable promise settles', async () => {
    const c = client(video);
    c.background('background');
    c.background('active');
    c.publish(video);
    await settle();
    expect(c.commands).toEqual([
      ['A', false],
      ['A', false],
    ]);
    c.camera.stop();
  });

  it('handles a new call during cleanup without handing its controls to the old owner', async () => {
    const c = client(video);
    const first = c.delayChange();
    c.background('background');
    c.publish({ ...video, phase: 'ended' });
    c.publish({ ...video, id: 'B' });
    first.reject(new Error('closed'));
    await settle();
    c.background('active');
    c.camera.change('A', true);
    expect(c.commands).toEqual([
      ['A', false],
      ['B', false],
    ]);
    expect(c.failures()).toBe(0);
    c.camera.change('B', true);
    expect(c.commands.at(-1)).toEqual(['B', true]);
    c.camera.stop();
  });

  it('handles late failures without acting on a new call or unmounted client', async () => {
    for (const action of ['end', 'switch', 'stop', 'still-active']) {
      const c = client(video);
      const gate = c.delayChange();
      c.background('background');
      c.background('active');
      if (action === 'end') c.publish({ ...video, phase: 'ended' });
      if (action === 'switch') c.publish({ ...video, id: 'B' });
      if (action === 'stop') c.camera.stop();
      gate.reject(new Error('closed'));
      await settle();
      expect(c.failures()).toBe(action === 'still-active' ? 1 : 0);
      expect(c.commands).toEqual([['A', false]]);
      c.camera.stop();
      expect(c.subscribers()).toBe(0);
    }
  });

  it('leaves voice, incoming rings, ended calls and the web client alone', async () => {
    const c = client(null, 'background');
    await c.camera.begin(async () => {
      throw new Error('unexpected start');
    });
    c.publish({ ...video, mode: 'voice' });
    c.publish({ ...video, phase: 'ringing', outgoing: false });
    c.publish({ ...video, phase: 'ended' });
    expect(c.commands).toEqual([]);
    c.camera.stop();
    const web = client(video, 'web');
    web.background('background');
    expect(web.subscribers()).toBe(0);
    expect(web.commands).toEqual([]);
    web.camera.change('A', false);
    expect(web.commands).toEqual([['A', false]]);
    web.camera.stop();
  });
});
