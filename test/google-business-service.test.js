import assert from 'node:assert/strict';
import test from 'node:test';

import { toGoogleRegularHours, toGoogleSpecialHours } from '../src/lib/google-business-api.js';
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

function specialHarness({ ourSpecial, googleSpecial, specialSnapshot, lastSyncAt = null }) {
  const hours = week('8:00 AM', '7:00 PM');
  let connection = {
    providerKey: 'google_business', status: 'connected', externalLocationId: 'locations/1', lastSyncAt,
    encryptedCredentials: { refreshTokenCiphertext: encryptProviderSecret('refresh-token', env) },
    publicConfig: { syncedHours: hours, syncedSpecialHours: specialSnapshot },
  };
  const state = { content: { specialHours: ourSpecial }, google: googleSpecial, patches: [], gets: 0 };
  const store = {
    async getProviderConnection() { return connection; },
    async upsertProviderConnection(input) { connection = { ...connection, ...input }; return connection; },
    async listStoreHours() { return hours; },
    async updateStoreHours(rows) { return rows; },
  };
  const siteContent = {
    async load() { return state.content; },
    async update(fn) { state.content = fn(structuredClone(state.content)); return state.content; },
  };
  const fetchImpl = async (url, init = {}) => {
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'at', expires_in: 3600 });
    if (init.method === 'PATCH') { state.patches.push(JSON.parse(init.body)); return json({}); }
    state.gets += 1;
    return json({ name: 'locations/1', title: 'Midway', regularHours: toGoogleRegularHours(hours), specialHours: toGoogleSpecialHours(state.google) });
  };
  const now = () => new Date('2026-12-20T18:00:00Z');
  return { service: createGoogleBusinessService({ store, siteContent, env, fetchImpl, now }), state, get connection() { return connection; } };
}

test('holiday hours added in Google are pulled into the website', async () => {
  const h = specialHarness({
    ourSpecial: [{ date: '2026-12-25', closed: true, note: 'Christmas' }],
    googleSpecial: [{ date: '2026-12-25', closed: true }, { date: '2026-12-31', open: '8:00 AM', close: '3:00 PM' }],
    specialSnapshot: '2026-12-25:closed',
  });
  const result = await h.service.sync();
  assert.equal(result.direction, 'pull');
  assert.equal(h.state.patches.length, 0);
  assert.deepEqual(h.state.content.specialHours.map(row => row.date), ['2026-12-25', '2026-12-31']);
  assert.equal(h.state.content.specialHours[0].note, 'Christmas');
});

test('holiday hours added on the website are pushed to Google', async () => {
  const h = specialHarness({
    ourSpecial: [{ date: '2026-12-25', closed: true }, { date: '2027-01-01', closed: true }],
    googleSpecial: [{ date: '2026-12-25', closed: true }],
    specialSnapshot: '2026-12-25:closed',
  });
  const result = await h.service.sync();
  assert.equal(result.direction, 'push');
  assert.equal(h.state.patches[0].specialHours.specialHourPeriods.length, 2);
});

test('page loads sync only when the last check is stale', async () => {
  const fresh = specialHarness({ ourSpecial: [], googleSpecial: [], specialSnapshot: '', lastSyncAt: '2026-12-20T17:55:00Z' });
  assert.equal(await fresh.service.syncIfStale(), null);
  assert.equal(fresh.state.gets, 0);
  const stale = specialHarness({ ourSpecial: [], googleSpecial: [], specialSnapshot: '', lastSyncAt: '2026-12-20T17:00:00Z' });
  const result = await stale.service.syncIfStale();
  assert.equal(result.direction, 'check');
});

test('google connect keeps the sign-in when Google has not granted quota yet, then finds the listing on sync', async () => {
  let connection = { providerKey: 'google_business', status: 'connecting', publicConfig: { pendingState: 'st' }, encryptedCredentials: {} };
  let quota = false;
  const store = {
    async getProviderConnection() { return connection; },
    async upsertProviderConnection(input) { connection = { ...connection, ...input }; return connection; },
    async listStoreHours() { return week('8:00 AM', '7:00 PM'); },
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async url => {
    if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
    if (!quota) return json({ error: { code: 429, message: "Quota exceeded for quota metric 'Requests'" } }, 429);
    if (url.includes('/accounts') && !url.includes('/locations')) return json({ accounts: [{ name: 'accounts/1' }] });
    if (url.includes('accounts/1/locations')) return json({ locations: [{ name: 'locations/9', title: 'Midway' }] });
    return json({ name: 'locations/9', title: 'Midway', regularHours: toGoogleRegularHours(week('8:00 AM', '7:00 PM')) });
  };
  const service = createGoogleBusinessService({ store, env, fetchImpl });
  const result = await service.completeAuth({ code: 'c', state: 'st', redirectUri: 'https://x/admin.html?provider=google' });
  assert.equal(result.status, 'connected');
  assert.match(result.warning, /approve/);
  assert.ok(connection.encryptedCredentials.refreshTokenCiphertext);
  quota = true;
  const synced = await service.sync();
  assert.equal(connection.externalLocationId, 'locations/9');
  assert.equal(synced.direction, 'check');
});
