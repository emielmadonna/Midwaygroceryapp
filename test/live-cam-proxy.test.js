import assert from 'node:assert/strict';
import test from 'node:test';

import { createLiveCamProxy } from '../src/lib/live-cam-proxy.js';
import { publicSiteContent, normalizeSiteContent } from '../src/lib/site-content.js';

const cam = (over = {}) => ({ load: async () => ({ liveCam: { enabled: true, provider: 'snapshot', url: 'https://cams.example.com/midway.jpg', ...over } }) });
const jpeg = (n = 1) => new Response(Buffer.alloc(10, n), { status: 200, headers: { 'content-type': 'image/jpeg' } });

test('live cam proxy fetches the configured snapshot once per minute', async () => {
  let calls = 0; let clock = 0;
  const proxy = createLiveCamProxy({ siteContent: cam(), now: () => clock, fetchImpl: async url => { calls += 1; assert.equal(url, 'https://cams.example.com/midway.jpg'); return jpeg(calls); } });
  const first = await proxy.latest();
  assert.equal(first.type, 'image/jpeg');
  await proxy.latest();
  assert.equal(calls, 1);
  clock = 61_000;
  await proxy.latest();
  assert.equal(calls, 2);
});

test('live cam proxy keeps the last good frame when the camera fails', async () => {
  let clock = 0; let fail = false;
  const proxy = createLiveCamProxy({ siteContent: cam(), now: () => clock, fetchImpl: async () => (fail ? new Response('nope', { status: 500 }) : jpeg()) });
  await proxy.latest();
  fail = true; clock = 120_000;
  const frame = await proxy.latest();
  assert.equal(frame.stale, true);
  assert.equal(frame.body.length, 10);
});

test('live cam proxy fetches nothing unless a snapshot cam is turned on', async () => {
  const fetchImpl = async () => { throw new Error('should not fetch'); };
  assert.equal(await createLiveCamProxy({ siteContent: cam({ enabled: false }), fetchImpl }).latest(), null);
  assert.equal(await createLiveCamProxy({ siteContent: cam({ provider: 'youtube' }), fetchImpl }).latest(), null);
});

test('public site sees our own URL for a snapshot cam, never the source', () => {
  const content = normalizeSiteContent({ liveCam: { enabled: true, provider: 'snapshot', url: 'https://cams.example.com/midway.jpg' } });
  assert.equal(publicSiteContent(content).liveCam.url, '/api/public/live-cam.jpg');
});
