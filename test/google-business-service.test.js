import assert from 'node:assert/strict';
import test from 'node:test';

import { toGoogleRegularHours } from '../src/lib/google-business-api.js';
import { createGoogleBusinessService } from '../src/lib/google-business-service.js';
import { encryptProviderSecret } from '../src/lib/provider-connections.js';

const env = { GOOGLE_BUSINESS_CLIENT_ID: 'cid', GOOGLE_BUSINESS_CLIENT_SECRET: 'secret', NODE_ENV: 'test' };
const week = (open, close) => ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
  .map(day => ({ day, open, close, closed: false }));

function harness({ ours, google, snapshot }) {
  let connection = {
    providerKey: 'google_business',
    status: 'connected',
    externalLocationId: 'locations/1',
    encryptedCredentials: { refreshTokenCiphertext: encryptProviderSecret('refresh-token', env) },
    publicConfig: { syncedHours: snapshot },
  };
  const state = { ours, google, patches: [] };
  const store = {
    async getProviderConnection() { return connection; },
    async upsertProviderConnection(input) { connection = { ...connection, ...input }; return connection; },
    async listStoreHours() { return state.ours; },
    async updateStoreHours(rows) { state.ours = rows; return rows; },
  };
  const fetchImpl = async (url, init = {}) => {
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'at', expires_in: 3600 });
    if (init.method === 'PATCH') { state.patches.push(JSON.parse(init.body)); return json({}); }
    return json({ name: 'locations/1', title: 'Midway', regularHours: toGoogleRegularHours(state.google) });
  };
  const service = createGoogleBusinessService({ store, env, fetchImpl });
  return { service, state, get connection() { return connection; } };
}

test('google sync pushes when only the website changed', async () => {
  const h = harness({ ours: week('7:00 AM', '8:00 PM'), google: week('8:00 AM', '7:00 PM'), snapshot: week('8:00 AM', '7:00 PM') });
  const result = await h.service.sync();
  assert.equal(result.direction, 'push');
  assert.equal(h.state.patches.length, 1);
  assert.ok(h.state.patches[0].regularHours.periods.length >= 7);
});

test('google sync pulls when only Google changed', async () => {
  const h = harness({ ours: week('8:00 AM', '7:00 PM'), google: week('9:00 AM', '6:00 PM'), snapshot: week('8:00 AM', '7:00 PM') });
  const result = await h.service.sync();
  assert.equal(result.direction, 'pull');
  assert.equal(h.state.patches.length, 0);
  assert.equal(h.state.ours.find(row => row.day === 'monday').open, '9:00 AM');
});

test('google sync keeps the website hours on a conflict and records the snapshot', async () => {
  const h = harness({ ours: week('7:00 AM', '8:00 PM'), google: week('9:00 AM', '6:00 PM'), snapshot: week('8:00 AM', '7:00 PM') });
  const result = await h.service.sync();
  assert.equal(result.direction, 'push');
  assert.match(result.conflict, /website/);
  assert.equal(h.connection.publicConfig.syncedHours.find(row => row.day === 'monday').open, '7:00 AM');
});

test('google sync does nothing when the hours already match', async () => {
  const h = harness({ ours: week('8:00 AM', '7:00 PM'), google: week('8:00 AM', '7:00 PM'), snapshot: null });
  const result = await h.service.sync();
  assert.equal(result.direction, 'check');
  assert.equal(h.state.patches.length, 0);
});

test('google sync is skipped when not connected', async () => {
  const service = createGoogleBusinessService({ store: { getProviderConnection: async () => null, listStoreHours: async () => [] }, env });
  assert.equal((await service.sync()).direction, 'skipped');
  assert.equal(await service.afterLocalHoursChange(), null);
});
