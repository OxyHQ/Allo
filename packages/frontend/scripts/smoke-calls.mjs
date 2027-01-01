// Two independent browser contexts. Signalling runs over the in-process
// harness here. The companion realdb suite exercises MLS and signed routes.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';

export async function smokeCalls(browser, root) {
  const content = execFileSync('bun', ['scripts/build-webrtc-fixture.ts'], {
    encoding: 'utf8',
    maxBuffer: 3_000_000,
  });
  const pages = await Promise.all([browser.newPage(), browser.newPage()]);
  try {
    await Promise.all(
      pages.map(async (page) => {
        await page.route('**/*', (route) =>
          new URL(route.request().url()).origin === root ? route.continue() : route.abort(),
        );
        await page.addInitScript({ content });
        await page.goto(root + '/calls');
        await page.getByText('Sign in with Oxy', { exact: true }).waitFor({ timeout: 12000 });
        await page.evaluate(async () => {
          const f = globalThis.fixture;
          // Synthetic input only. The destination never feeds the speakers.
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 48;
          const paint = canvas.getContext('2d');
          const video = canvas.captureStream(20);
          f.clock = setInterval(() => {
            paint.fillStyle = Date.now() % 200 > 100 ? 'blue' : 'green';
            paint.fillRect(0, 0, 64, 48);
          }, 50);
          f.audio = new AudioContext();
          const target = f.audio.createMediaStreamDestination();
          const source = f.audio.createOscillator();
          source.frequency.value = 330;
          source.connect(target);
          source.start();
          await f.audio.resume();
          f.input = new MediaStream([...target.stream.getAudioTracks(), ...video.getVideoTracks()]);
          Object.defineProperty(navigator, 'mediaDevices', {
            value: { getUserMedia: async () => f.input },
          });
          const encryption = f.createEncryption();
          try {
            const worker = encryption.options.encryption.worker;
            await new Promise((resolve, reject) => {
              const limit = setTimeout(
                () => reject(Error('No encryption worker acknowledgement')),
                5000,
              );
              worker.onmessage = ({ data }) => {
                if (data.kind === 'initAck') {
                  clearTimeout(limit);
                  resolve();
                }
              };
              worker.onerror = () => reject(Error('Encryption worker failed to load'));
              worker.postMessage({
                kind: 'init',
                data: { loglevel: 4, keyProviderOptions: { sharedKey: false } },
              });
            });
          } finally {
            encryption.dispose();
          }
          f.media = f.createCallMedia();
          f.candidates = [];
          f.media.onCandidates((items) => f.candidates.push(...items));
          f.media.onConnectionState((state) => {
            f.state = state;
          });
          await f.media.prepare({ mode: 'video', iceServers: [], relayOnly: false });
        });
      }),
    );
    const [a, b] = pages;
    const offer = await a.evaluate(() => globalThis.fixture.media.createOffer());
    assert.match(offer.sdp, /^a=fingerprint:/m);
    const answer = await b.evaluate((sdp) => globalThis.fixture.media.acceptOffer(sdp), offer);
    assert.match(answer.sdp, /^a=fingerprint:/m);
    await a.evaluate((sdp) => globalThis.fixture.media.acceptAnswer(sdp), answer);
    await Promise.all(
      pages.map(async (page, i) => {
        await page.waitForFunction(() => globalThis.fixture.candidates.length > 0, undefined, {
          timeout: 7500,
        });
        const candidates = await page.evaluate(() => globalThis.fixture.candidates);
        await pages[1 - i].evaluate(
          (items) => globalThis.fixture.media.addCandidates(items),
          candidates,
        );
      }),
    );
    for (const page of pages) {
      await page.waitForFunction(() => globalThis.fixture.state === 'connected', undefined, {
        timeout: 12000,
      });
      assert.equal(
        await page.evaluate(async () => {
          const f = globalThis.fixture;
          const remote = f.media.remoteStream();
          f.analyser = f.audio.createAnalyser();
          f.audio.createMediaStreamSource(remote).connect(f.analyser);
          f.video = document.createElement('video');
          f.video.muted = true;
          f.video.srcObject = remote;
          await f.video.play();
          return remote.getAudioTracks().length;
        }),
        1,
      );
      await page.waitForFunction(
        () => {
          const analyser = globalThis.fixture.analyser;
          const wave = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(wave);
          return wave.some((value) => Math.abs(value) > 0.015);
        },
        undefined,
        { timeout: 7500 },
      );
      await page.waitForFunction(
        () =>
          globalThis.fixture.video.videoWidth === 64 && globalThis.fixture.video.currentTime > 0.08,
        undefined,
        { timeout: 7500 },
      );
    }
    for (const page of pages) {
      const stopped = await page.evaluate(async () => {
        const f = globalThis.fixture;
        const tracks = f.input.getTracks();
        await f.media.setMuted(true);
        await f.media.setCameraEnabled(false);
        const muted = tracks.every((track) => !track.enabled);
        await f.media.close();
        clearInterval(f.clock);
        await f.audio.close();
        return (
          muted &&
          tracks.every((track) => track.readyState === 'ended') &&
          !f.media.localStream() &&
          !f.media.remoteStream()
        );
      });
      assert.equal(stopped, true);
    }
    console.log(
      'Allo WebRTC passed bidirectional video, decoded audio, mute, camera, teardown and room worker checks',
    );
  } finally {
    await Promise.all(pages.map((page) => page.close()));
  }
}
