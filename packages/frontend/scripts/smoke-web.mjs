// The real release bundle, response headers, worker and browser storage. All
// remote requests are intercepted. No Oxy account or remote Allo device.
import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { chromium } from 'playwright';
import { channelPostSchema, channelSchema } from '@allo/shared-types';
import { smokeCalls } from './smoke-calls.mjs';
import worker from '../../../deploy/web/worker.mjs';

// Reject incomplete public fixtures before waiting on the browser.
const channel = channelSchema.parse({
  id: 'example-channel',
  handle: 'lago',
  name: 'Lago',
  kind: 'standard',
  state: 'live',
  createdAt: '2026-10-12T11:00:00Z',
  lastPostAt: '2026-10-12T12:00:00Z',
  url: 'https://allo.you/ch/lago',
  description: 'News from the lake',
  followerCount: 18,
  avatarUrl: null,
  ownerAccountId: 'public-owner',
});
const post = channelPostSchema.parse({
  id: 'test-post',
  channelId: channel.id,
  text: 'A fixture from the public feed',
  publishedAt: channel.lastPostAt,
  editedAt: null,
  state: 'live',
  url: channel.url + '/test-post',
  myReaction: null,
  reactions: [],
  media: [{ kind: 'video', url: 'https://cloud.oxy.so/local-fixture.webm', mime: 'video/webm' }],
});
const dist = resolve('dist');
const mime = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.svg': 'image/svg+xml',
};
const assets = {
  async fetch(url) {
    const path = resolve(dist, '.' + new URL(url).pathname);
    if (!path.startsWith(dist + '/')) throw Error('bad_asset');
    const body = await readFile(path).catch(() => null);
    return new Response(body, {
      status: body ? 200 : 404,
      headers: { 'content-type': mime[extname(path)] ?? 'application/octet-stream' },
    });
  },
};
const requests = [];
const network = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  requests.push({ url: String(url), options });
  assert.equal(new URL(url).origin, 'https://api.allo.you');
  return Response.json(
    { document: 'page', lang: 'en', head: '<title>Allo</title>', body: '' },
    { headers: { 'content-type': 'application/vnd.bloom.document+json' } },
  );
};
const server = createServer(async (req, res) => {
  const answer = await worker.fetch(
    new Request('http://127.0.0.1' + req.url, { method: req.method, headers: req.headers }),
    { ASSETS: assets },
  );
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const root = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({
  headless: true,
  // Keep Web Audio's clock running even on hosts without a working output
  // device. The call test still verifies decoded samples on both peers.
  args: ['--disable-audio-output'],
  channel: process.env.ALLO_BROWSER_CHANNEL || undefined,
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const errors = [];
  let video;

  page.on('pageerror', (err) => {
    errors.push(err.message);
    console.error(err.stack?.slice(0, 550));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /Trusted|Content Security Policy|Uncaught/.test(msg.text())) {
      errors.push(msg.text());
      console.error(msg.text().slice(0, 300));
    }
  });
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === root) return route.continue();
    if (url.href === post.media[0].url && video) {
      return route.fulfill({
        body: video,
        contentType: 'video/webm',
        headers: { 'access-control-allow-origin': root },
      });
    }
    if (url.origin === 'https://api.allo.you' && url.pathname.startsWith('/public/channels')) {
      const json = {
        '/public/channels': { items: [channel], nextCursor: null },
        '/public/channels/lago': { channel },
        '/public/channels/lago/posts': { items: [post], nextCursor: null },
        '/public/channels/lago/posts/test-post': { post, channel },
      }[url.pathname];
      if (json) return route.fulfill({ json, headers: { 'access-control-allow-origin': '*' } });
    }
    if (url.origin === 'https://api.oxy.so') {
      const headers = {
        'access-control-allow-origin': root,
        'access-control-allow-credentials': 'true',
        'access-control-allow-headers':
          route.request().headers()['access-control-request-headers'] || '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
      };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
      if (url.pathname.startsWith('/auth/oauth/client/'))
        return route.fulfill({
          headers,
          json: {
            application: {
              id: 'fixture',
              name: 'Allo',
              type: 'first_party',
              isOfficial: true,
              isInternal: false,
              scopes: [],
            },
          },
        });
      if (url.pathname === '/auth/session/create')
        return route.fulfill({
          headers,
          json: {
            authorizeCode: 'fixture',
            userCode: 'B2D4-K8ML',
            qrPayload: 'https://example.invalid/local',
            approvalUrl: 'https://example.invalid/local',
            status: 'pending',
            expiresAt: Date.now() + 120000,
          },
        });
      if (url.pathname.startsWith('/auth/session/status/'))
        return route.fulfill({ headers, json: { status: 'pending', authorized: false } });
    }
    return route.abort();
  });
  const shot = async (name) => {
    if (process.env.ALLO_SCREENS)
      await page.screenshot({ path: resolve(process.env.ALLO_SCREENS, name + '.png') });
  };
  await page.goto(root);
  await page.getByText('Sign in with Oxy', { exact: true }).waitFor({ timeout: 12000 });
  await shot('home');
  // The same guest view also sits inside Mention's narrow chat pane.
  const initialSize = page.viewportSize();
  await page.setViewportSize({ width: 280, height: 512 });
  const checkSignIn = async () => {
    const signIn = page.getByRole('button', { name: 'Sign in with Oxy' });
    const box = await signIn.boundingBox({ timeout: 5000 });
    assert.ok(
      box && box.x > 0 && Math.abs(2 * box.x + box.width - page.viewportSize().width) < 2,
      'Sign-in must fit and stay centered',
    );
  };
  await checkSignIn();
  await page.setViewportSize({ width: 640, height: 224 });
  const footer = page.getByRole('link', { name: 'Built by Oxy' });
  await footer.scrollIntoViewIfNeeded();
  const link = await footer.boundingBox();
  assert.ok(
    link && link.y >= 0 && link.y + link.height <= 224,
    'Guest links must be reachable in landscape',
  );
  await page.setViewportSize(initialSize);
  // A short silent clip produced entirely inside the isolated browser.
  video = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 48;
      const context = canvas.getContext('2d');
      const stream = canvas.captureStream(20);
      const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
      const parts = [];
      recorder.ondataavailable = (event) => parts.push(event.data);
      const done = new Promise((resolve) => {
        recorder.onstop = resolve;
      });
      recorder.start();
      for (let i = 0; i < 12; i++) {
        context.fillStyle = i % 2 ? '#2394dd' : '#693fc9';
        context.fillRect(0, 0, 64, 48);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      recorder.stop();
      await done;
      for (const track of stream.getTracks()) track.stop();
      return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
    }),
  );
  await page.getByText('Sign in with Oxy', { exact: true }).click({ timeout: 5000 });
  await page.getByTestId('inline-commons-qr').waitFor({ timeout: 8000 });
  await page.getByTestId('signin-qr-code').waitFor({ timeout: 8000 });
  assert.equal(await page.getByTestId('signin-qr-code').textContent(), 'B2D4-K8ML');
  await shot('qr');
  await page.goto(root);
  await page.getByText('Sign in with Oxy', { exact: true }).waitFor({ timeout: 12000 });
  assert.equal(await page.evaluate(() => Boolean(globalThis.trustedTypes?.defaultPolicy)), true);
  const result = await page.evaluate(async () => {
    const engine = new Worker('/allo-engine.js');
    let id = 0;
    function send(command) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker did not answer')), 5000);
        engine.onmessage = ({ data }) => {
          clearTimeout(timer);
          const answer = JSON.parse(data.reply);
          resolve(answer.error ? answer.error.code : answer.ok);
        };
        engine.onerror = () => {
          clearTimeout(timer);
          reject(new Error('worker failed'));
        };
        engine.postMessage({ id: ++id, command });
      });
    }
    try {
      const open = { action: 'open', account: 'temporary-local-device' };
      const first = await send(open);
      await send({ action: 'call', op: 'prepareDevice', fields: {} });
      await send({ action: 'call', op: 'setAppData', fields: { data: 'fixture' } });
      const saved = await send({ action: 'save' });
      await send({ action: 'close' });
      const restored = await send(open);
      const value = await send({ action: 'call', op: 'appData', fields: {} });
      const other = await send({ ...open, account: 'other-local-device' });
      await send({ action: 'forget' });
      return { first, saved, restored, value, other };
    } finally {
      engine.terminate();
    }
  });
  assert.deepEqual(
    { ...result, other: undefined },
    { first: false, saved: true, restored: true, value: 'fixture', other: undefined },
  );
  assert.equal(typeof result.other, 'string');
  await page.getByText('Discover', { exact: true }).click();
  await page.getByText('Lago', { exact: true }).first().waitFor({ timeout: 6000 });
  await shot('channels');
  await page.getByRole('button', { name: /Lago/ }).first().click({ timeout: 5000 });
  await page.getByText(post.text).first().waitFor({ timeout: 6000 });
  await shot('channel');
  await page.getByText('Play video', { exact: true }).first().click({ timeout: 5000 });
  const player = page.locator('video').first();
  await player.waitFor({ timeout: 5000 });
  await player.evaluate(async (video) => {
    video.muted = true;
    await video.play();
  });
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.05, undefined, {
    timeout: 5000,
  });
  await shot('video');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(root + '/ch/lago/test-post');
  await page.getByText(post.text).first().waitFor({ timeout: 6000 });
  await shot('post');
  await page.setViewportSize({ width: 280, height: 512 });
  await checkSignIn();
  await page.setViewportSize({ width: 390, height: 844 });
  const publicRequests = requests.length;
  for (const path of [
    '/c/test-guest?text=PRIVATE_DRAFT%20%26%20%F0%9F%8E%A5',
    '/c/thread_1/event_2',
    '/share?text=PRIVATE_DRAFT&to=test-guest',
  ]) {
    const response = await page.goto(root + path);
    assert.equal(response?.status(), 200);
    assert.equal(response.headers()['referrer-policy'], 'no-referrer');
    assert.equal(response.headers()['x-robots-tag'], 'noindex');
    await page.getByText('Sign in with Oxy', { exact: true }).waitFor({ timeout: 6000 });
    assert.equal((await page.locator('body').innerText()).includes('PRIVATE_DRAFT'), false);
    assert.equal(requests.length, publicRequests, 'A private link requested public document data');
  }
  assert.ok(
    requests.every(
      ({ url, options }) =>
        !url.includes('PRIVATE_DRAFT') && Object.keys(options.headers).length === 1,
    ),
  );
  await shot('invitation');
  assert.deepEqual(errors, []);
  await smokeCalls(browser, root);
  console.log(
    'Chrome passed signed-out, Commons QR, CSP, worker storage, discovery, channel playback, deep link and draft checks',
  );
} finally {
  await browser.close();
  server.close();
  globalThis.fetch = network;
}
