import test from 'node:test';
import assert from 'node:assert/strict';

import { createRetryingFetch } from '../src/lib/supabase-server.js';

const noSleep = async () => {};

function sequence(responses) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
  };
  return { calls, fetchImpl };
}

test('retries the Supabase "JWT issued at future" clock-skew rejection, even for writes', async () => {
  const { calls, fetchImpl } = sequence([
    { status: 401, body: { message: 'JWT issued at future' } },
    { status: 201, body: { ok: true } },
  ]);
  const response = await createRetryingFetch({ fetchImpl, sleep: noSleep })('https://x/rest/v1/t', { method: 'POST', body: '{}' });
  assert.equal(response.status, 201);
  assert.equal(calls.length, 2);
});

test('does not retry real auth failures', async () => {
  const { calls, fetchImpl } = sequence([{ status: 401, body: { message: 'Invalid API key' } }]);
  const response = await createRetryingFetch({ fetchImpl, sleep: noSleep })('https://x/rest/v1/t');
  assert.equal(response.status, 401);
  assert.equal(calls.length, 1);
});

test('retries gateway errors for reads but never for writes', async () => {
  const read = sequence([{ status: 503 }, { status: 200 }]);
  assert.equal((await createRetryingFetch({ fetchImpl: read.fetchImpl, sleep: noSleep })('https://x', { method: 'GET' })).status, 200);
  assert.equal(read.calls.length, 2);

  const write = sequence([{ status: 503 }, { status: 200 }]);
  assert.equal((await createRetryingFetch({ fetchImpl: write.fetchImpl, sleep: noSleep })('https://x', { method: 'PATCH', body: '{}' })).status, 503);
  assert.equal(write.calls.length, 1);
});

test('gives up after the retry budget', async () => {
  const { calls, fetchImpl } = sequence([
    { status: 401, body: { message: 'JWT issued at future' } },
    { status: 401, body: { message: 'JWT issued at future' } },
    { status: 401, body: { message: 'JWT issued at future' } },
  ]);
  const response = await createRetryingFetch({ fetchImpl, sleep: noSleep, retries: 2 })('https://x');
  assert.equal(response.status, 401);
  assert.equal(calls.length, 3);
});
