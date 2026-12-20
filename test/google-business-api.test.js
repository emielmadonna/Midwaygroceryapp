import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GOOGLE_BUSINESS_SCOPE,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  refreshGoogleAccessToken,
  createGoogleBusinessClient,
  findFuelAttributes,
  toGoogleRegularHours,
  fromGoogleRegularHours,
  toGoogleSpecialHours,
  fromGoogleSpecialHours,
  hoursEqual,
  parseClockTime,
  formatClockTime,
} from '../src/lib/google-business-api.js';
import { defaultStoreHours } from '../src/lib/default-hours.js';

const INFO = 'https://mybusinessbusinessinformation.googleapis.com/v1';

function jsonResponse(body, status = 200) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Records each call and replies from a queue (or a function of the call).
function mockFetch(replies) {
  const calls = [];
  const queue = Array.isArray(replies) ? [...replies] : null;
  const fetchImpl = async (url, init = {}) => {
    const call = {
      url: new URL(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body,
    };
    calls.push(call);
    const reply = queue ? queue.shift() : replies(call);
    if (!reply) throw new Error(`Unexpected fetch ${call.method} ${url}`);
    return jsonResponse(reply.body, reply.status ?? 200);
  };
  return { fetchImpl, calls };
}

// ── OAuth ────────────────────────────────────────────────────────────────

test('buildGoogleAuthUrl includes offline access, consent prompt and business scope', () => {
  const url = new URL(buildGoogleAuthUrl({ clientId: 'cid', redirectUri: 'https://x.test/cb', state: 'st8' }));
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('client_id'), 'cid');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://x.test/cb');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), GOOGLE_BUSINESS_SCOPE);
  assert.equal(GOOGLE_BUSINESS_SCOPE, 'https://www.googleapis.com/auth/business.manage');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(url.searchParams.get('state'), 'st8');
});

test('buildGoogleAuthUrl requires clientId and redirectUri', () => {
  assert.throws(() => buildGoogleAuthUrl({ redirectUri: 'x' }), /client ID/);
  assert.throws(() => buildGoogleAuthUrl({ clientId: 'x' }), /redirect URI/);
});

test('exchangeGoogleCode posts form body and returns tokens with expiresAt', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: {
    access_token: 'at', refresh_token: 'rt', expires_in: 3599, scope: GOOGLE_BUSINESS_SCOPE,
  } }]);
  const now = () => new Date('2026-01-01T00:00:00.000Z');
  const result = await exchangeGoogleCode({
    clientId: 'cid', clientSecret: 'sec', redirectUri: 'https://x.test/cb', code: 'c0de', fetchImpl, now,
  });
  assert.deepEqual(result, {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAt: '2026-01-01T00:59:59.000Z',
    scope: GOOGLE_BUSINESS_SCOPE,
  });
  assert.equal(calls[0].url.toString(), 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'c0de');
  assert.equal(form.get('client_id'), 'cid');
  assert.equal(form.get('client_secret'), 'sec');
  assert.equal(form.get('redirect_uri'), 'https://x.test/cb');
});

test('refreshGoogleAccessToken posts refresh grant; omits refreshToken when not returned', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: { access_token: 'at2', expires_in: 60, scope: 's' } }]);
  const now = () => new Date('2026-01-01T00:00:00.000Z');
  const result = await refreshGoogleAccessToken({ clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt', fetchImpl, now });
  assert.deepEqual(result, { accessToken: 'at2', expiresAt: '2026-01-01T00:01:00.000Z', scope: 's' });
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'rt');
});

test('token invalid_grant maps to GOOGLE_BUSINESS_AUTH', async () => {
  const { fetchImpl } = mockFetch([{ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }]);
  await assert.rejects(
    refreshGoogleAccessToken({ clientId: 'c', clientSecret: 's', refreshToken: 'r', fetchImpl }),
    err => err.code === 'GOOGLE_BUSINESS_AUTH' && err.statusCode === 400 && /expired or revoked/.test(err.message),
  );
});

// ── Client requests ──────────────────────────────────────────────────────

test('client requires an access token', () => {
  assert.throws(() => createGoogleBusinessClient({}), err => err.code === 'GOOGLE_BUSINESS_AUTH');
});

test('listAccounts paginates and sends bearer token', async () => {
  const { fetchImpl, calls } = mockFetch([
    { body: { accounts: [{ name: 'accounts/1' }], nextPageToken: 'p2' } },
    { body: { accounts: [{ name: 'accounts/2' }] } },
  ]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  const accounts = await client.listAccounts();
  assert.deepEqual(accounts.map(a => a.name), ['accounts/1', 'accounts/2']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://mybusinessaccountmanagement.googleapis.com/v1/accounts');
  assert.equal(calls[0].url.searchParams.get('pageToken'), null);
  assert.equal(calls[1].url.searchParams.get('pageToken'), 'p2');
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.Authorization, 'Bearer tok');
  }
});

test('listLocations uses readMask and paginates', async () => {
  const { fetchImpl, calls } = mockFetch([
    { body: { locations: [{ name: 'locations/a' }], nextPageToken: 'n' } },
    { body: { locations: [{ name: 'locations/b' }] } },
  ]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  const locations = await client.listLocations('accounts/123');
  assert.deepEqual(locations.map(l => l.name), ['locations/a', 'locations/b']);
  assert.equal(calls[0].url.pathname, '/v1/accounts/123/locations');
  assert.equal(calls[0].url.host, 'mybusinessbusinessinformation.googleapis.com');
  assert.equal(calls[0].url.searchParams.get('readMask'), 'name,title,storefrontAddress,regularHours,specialHours,profile,categories');
  assert.equal(calls[1].url.searchParams.get('pageToken'), 'n');
  assert.equal(calls[1].url.searchParams.get('readMask'), 'name,title,storefrontAddress,regularHours,specialHours,profile,categories');
});

test('listLocations returns [] when Google omits the locations key', async () => {
  const { fetchImpl } = mockFetch([{ body: {} }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  assert.deepEqual(await client.listLocations('accounts/1'), []);
});

test('getLocation uses default and custom readMask', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: { name: 'locations/9' } }, { body: { name: 'locations/9' } }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  assert.deepEqual(await client.getLocation('locations/9'), { name: 'locations/9' });
  assert.equal(calls[0].url.toString().split('?')[0], `${INFO}/locations/9`);
  assert.equal(calls[0].url.searchParams.get('readMask'), 'name,title,regularHours,specialHours,profile,categories');
  await client.getLocation('locations/9', 'name');
  assert.equal(calls[1].url.searchParams.get('readMask'), 'name');
});

test('updateHours PATCHes regularHours only when no special hours given', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: { name: 'locations/9' } }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  await client.updateHours('locations/9', { hours: defaultStoreHours() });
  const call = calls[0];
  assert.equal(call.method, 'PATCH');
  assert.equal(call.url.pathname, '/v1/locations/9');
  assert.equal(call.url.searchParams.get('updateMask'), 'regularHours');
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.equal(call.headers.Authorization, 'Bearer tok');
  const body = JSON.parse(call.body);
  assert.deepEqual(Object.keys(body), ['regularHours']);
  assert.equal(body.regularHours.periods.length, 5);
});

test('updateHours includes specialHours in mask and body when provided', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: {} }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  await client.updateHours('locations/9', {
    hours: defaultStoreHours(),
    specialHours: [{ date: '2026-12-25', closed: true, note: 'Christmas' }],
  });
  assert.equal(calls[0].url.searchParams.get('updateMask'), 'regularHours,specialHours');
  const body = JSON.parse(calls[0].body);
  assert.deepEqual(body.specialHours, {
    specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }],
  });
});

test('updateHours rejects when neither hours nor specialHours given', () => {
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl: async () => { throw new Error('no'); } });
  assert.throws(() => client.updateHours('locations/9', {}), err => err.code === 'GOOGLE_BUSINESS_VALIDATION');
});

test('updateDescription PATCHes profile.description', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: {} }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  const description = 'Grocery, deli, unleaded gas and diesel fuel, RV park.';
  await client.updateDescription('locations/9', description);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url.pathname, '/v1/locations/9');
  assert.equal(calls[0].url.searchParams.get('updateMask'), 'profile.description');
  assert.deepEqual(JSON.parse(calls[0].body), { profile: { description } });
});

test('updateDescription validates 750-char limit before calling Google', () => {
  let called = false;
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl: async () => { called = true; return jsonResponse({}); } });
  assert.throws(() => client.updateDescription('locations/9', 'x'.repeat(751)), err => err.code === 'GOOGLE_BUSINESS_VALIDATION' && /750/.test(err.message));
  assert.throws(() => client.updateDescription('locations/9', 42), err => err.code === 'GOOGLE_BUSINESS_VALIDATION');
  assert.equal(called, false);
});

test('updateDescription accepts exactly 750 chars', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: {} }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  await client.updateDescription('locations/9', 'y'.repeat(750));
  assert.equal(calls.length, 1);
});

test('listAttributeDefinitions sends category/region/language and paginates', async () => {
  const { fetchImpl, calls } = mockFetch([
    { body: { attributeMetadata: [{ parent: 'attributes/a' }], nextPageToken: 't' } },
    { body: { attributeMetadata: [{ parent: 'attributes/b' }] } },
  ]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  const defs = await client.listAttributeDefinitions({ categoryName: 'categories/gcid:gas_station' });
  assert.deepEqual(defs.map(d => d.parent), ['attributes/a', 'attributes/b']);
  assert.equal(calls[0].url.toString().split('?')[0], `${INFO}/attributes`);
  assert.equal(calls[0].url.searchParams.get('categoryName'), 'categories/gcid:gas_station');
  assert.equal(calls[0].url.searchParams.get('regionCode'), 'US');
  assert.equal(calls[0].url.searchParams.get('languageCode'), 'en');
  assert.equal(calls[1].url.searchParams.get('pageToken'), 't');
});

test('listAttributeDefinitions honours custom region/language and requires category', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: {} }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  await client.listAttributeDefinitions({ categoryName: 'c', regionCode: 'CA', languageCode: 'fr' });
  assert.equal(calls[0].url.searchParams.get('regionCode'), 'CA');
  assert.equal(calls[0].url.searchParams.get('languageCode'), 'fr');
  await assert.rejects(client.listAttributeDefinitions({}), err => err.code === 'GOOGLE_BUSINESS_VALIDATION');
});

test('getAttributes GETs location attributes', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: { name: 'locations/9/attributes', attributes: [] } }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  const result = await client.getAttributes('locations/9');
  assert.equal(result.name, 'locations/9/attributes');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url.toString(), `${INFO}/locations/9/attributes`);
});

test('updateAttributes PATCHes with attributeMask and normalized names', async () => {
  const { fetchImpl, calls } = mockFetch([{ body: {} }]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  await client.updateAttributes('locations/9', [
    { name: 'attributes/sells_diesel', values: [true] },
    { name: 'sells_unleaded', values: [true] },
  ]);
  const call = calls[0];
  assert.equal(call.method, 'PATCH');
  assert.equal(call.url.pathname, '/v1/locations/9/attributes');
  assert.equal(call.url.searchParams.get('attributeMask'), 'attributes/sells_diesel,attributes/sells_unleaded');
  assert.deepEqual(JSON.parse(call.body), {
    name: 'locations/9/attributes',
    attributes: [
      { name: 'attributes/sells_diesel', values: [true] },
      { name: 'attributes/sells_unleaded', values: [true] },
    ],
  });
});

test('updateAttributes rejects empty list', () => {
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl: async () => jsonResponse({}) });
  assert.throws(() => client.updateAttributes('locations/9', []), err => err.code === 'GOOGLE_BUSINESS_VALIDATION');
});

// ── Error mapping ────────────────────────────────────────────────────────

for (const [status, code] of [
  [401, 'GOOGLE_BUSINESS_AUTH'],
  [403, 'GOOGLE_BUSINESS_AUTH'],
  [404, 'GOOGLE_BUSINESS_NOT_FOUND'],
  [429, 'GOOGLE_BUSINESS_RATE_LIMIT'],
  [400, 'GOOGLE_BUSINESS_ERROR'],
  [500, 'GOOGLE_BUSINESS_ERROR'],
]) {
  test(`HTTP ${status} maps to ${code} with Google's message`, async () => {
    const { fetchImpl } = mockFetch([{ status, body: { error: { code: status, message: `boom ${status}`, status: 'X' } } }]);
    const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
    await assert.rejects(client.getLocation('locations/9'), err => {
      assert.equal(err.code, code);
      assert.equal(err.statusCode, status);
      assert.match(err.message, new RegExp(`boom ${status}`));
      return true;
    });
  });
}

test('error with non-JSON body still maps status', async () => {
  const fetchImpl = async () => new Response('<html>bad gateway</html>', { status: 502 });
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  await assert.rejects(client.listAccounts(), err => err.code === 'GOOGLE_BUSINESS_ERROR' && err.statusCode === 502);
});

test('pagination errors mid-way propagate', async () => {
  const { fetchImpl } = mockFetch([
    { body: { accounts: [{ name: 'accounts/1' }], nextPageToken: 'p2' } },
    { status: 429, body: { error: { message: 'Quota exceeded' } } },
  ]);
  const client = createGoogleBusinessClient({ accessToken: 'tok', fetchImpl });
  await assert.rejects(client.listAccounts(), err => err.code === 'GOOGLE_BUSINESS_RATE_LIMIT' && /Quota exceeded/.test(err.message));
});

// ── Fuel attributes ──────────────────────────────────────────────────────

test('findFuelAttributes returns BOOL fuel-related definitions only', () => {
  const defs = [
    { parent: 'attributes/has_diesel', valueType: 'BOOL', displayName: 'Diesel' },
    { parent: 'attributes/sells_unleaded', valueType: 'BOOL', displayName: 'Regular' },
    { parent: 'attributes/x1', valueType: 'BOOL', displayName: 'Gasoline' },
    { parent: 'attributes/x2', valueType: 'BOOL', displayName: 'Pay at pump' },
    { parent: 'attributes/has_fuel_premium', valueType: 'BOOL', displayName: 'Premium' },
    { parent: 'attributes/fuel_types', valueType: 'ENUM', displayName: 'Fuel types' },
    { parent: 'attributes/has_restroom', valueType: 'BOOL', displayName: 'Restroom' },
    { parent: 'attributes/old_diesel', valueType: 'BOOL', displayName: 'Diesel', deprecated: true },
  ];
  assert.deepEqual(
    findFuelAttributes(defs).map(d => d.parent),
    ['attributes/has_diesel', 'attributes/sells_unleaded', 'attributes/x1', 'attributes/x2', 'attributes/has_fuel_premium'],
  );
  assert.equal(findFuelAttributes({ attributeMetadata: defs }).length, 5);
  assert.deepEqual(findFuelAttributes(undefined), []);
});

// ── Time helpers ─────────────────────────────────────────────────────────

test('parseClockTime / formatClockTime', () => {
  assert.equal(parseClockTime('8:00 AM'), 480);
  assert.equal(parseClockTime('7:30 PM'), 19 * 60 + 30);
  assert.equal(parseClockTime('12:00 AM'), 0);
  assert.equal(parseClockTime('12:00 PM'), 720);
  assert.equal(parseClockTime('9 pm'), 21 * 60);
  assert.equal(parseClockTime('25:00'), null);
  assert.equal(formatClockTime(480), '8:00 AM');
  assert.equal(formatClockTime(1170), '7:30 PM');
  assert.equal(formatClockTime(0), '12:00 AM');
  assert.equal(formatClockTime(1440), '12:00 AM');
  assert.equal(formatClockTime(720), '12:00 PM');
});

// ── Regular hours ────────────────────────────────────────────────────────

test('toGoogleRegularHours omits closed days and always includes minutes', () => {
  const result = toGoogleRegularHours(defaultStoreHours());
  assert.deepEqual(result.periods, [
    { openDay: 'SUNDAY', openTime: { hours: 8, minutes: 0 }, closeDay: 'SUNDAY', closeTime: { hours: 17, minutes: 0 } },
    { openDay: 'MONDAY', openTime: { hours: 8, minutes: 0 }, closeDay: 'MONDAY', closeTime: { hours: 17, minutes: 0 } },
    { openDay: 'THURSDAY', openTime: { hours: 8, minutes: 0 }, closeDay: 'THURSDAY', closeTime: { hours: 19, minutes: 0 } },
    { openDay: 'FRIDAY', openTime: { hours: 8, minutes: 0 }, closeDay: 'FRIDAY', closeTime: { hours: 19, minutes: 0 } },
    { openDay: 'SATURDAY', openTime: { hours: 8, minutes: 0 }, closeDay: 'SATURDAY', closeTime: { hours: 19, minutes: 0 } },
  ]);
});

test('toGoogleRegularHours handles minutes, midnight close and overnight close', () => {
  const { periods } = toGoogleRegularHours([
    { day: 'monday', open: '6:30 AM', close: '7:30 PM' },
    { day: 'friday', open: '8:00 AM', close: '12:00 AM' },
    { day: 'saturday', open: '6:00 PM', close: '2:00 AM' },
    { day: 'sunday', open: '12:00 AM', close: '12:00 AM' },
  ]);
  assert.deepEqual(periods, [
    { openDay: 'SUNDAY', openTime: { hours: 0, minutes: 0 }, closeDay: 'SUNDAY', closeTime: { hours: 24, minutes: 0 } },
    { openDay: 'MONDAY', openTime: { hours: 6, minutes: 30 }, closeDay: 'MONDAY', closeTime: { hours: 19, minutes: 30 } },
    { openDay: 'FRIDAY', openTime: { hours: 8, minutes: 0 }, closeDay: 'FRIDAY', closeTime: { hours: 24, minutes: 0 } },
    { openDay: 'SATURDAY', openTime: { hours: 18, minutes: 0 }, closeDay: 'SUNDAY', closeTime: { hours: 2, minutes: 0 } },
  ]);
});

test('toGoogleRegularHours rejects bad times and days', () => {
  assert.throws(() => toGoogleRegularHours([{ day: 'monday', open: 'noonish', close: '5:00 PM' }]), err => err.code === 'GOOGLE_BUSINESS_VALIDATION');
  assert.throws(() => toGoogleRegularHours([{ day: 'funday', open: '8:00 AM', close: '5:00 PM' }]), /Unknown day/);
});

test('fromGoogleRegularHours produces 7 rows with closed days', () => {
  const rows = fromGoogleRegularHours({ periods: [
    { openDay: 'MONDAY', openTime: { hours: 8 }, closeDay: 'MONDAY', closeTime: { hours: 19, minutes: 30 } },
  ] });
  assert.equal(rows.length, 7);
  assert.deepEqual(rows[1], { day: 'monday', open: '8:00 AM', close: '7:30 PM' });
  assert.deepEqual(rows[0], { day: 'sunday', closed: true });
  assert.deepEqual(fromGoogleRegularHours(undefined).every(r => r.closed), true);
});

test('fromGoogleRegularHours handles midnight (24:00 and next-day 0:00) and 24h', () => {
  const rows = fromGoogleRegularHours({ periods: [
    { openDay: 'FRIDAY', openTime: { hours: 8 }, closeDay: 'FRIDAY', closeTime: { hours: 24 } },
    { openDay: 'SATURDAY', openTime: { hours: 8 }, closeDay: 'SUNDAY', closeTime: {} },
    { openDay: 'SUNDAY', openTime: {}, closeDay: 'SUNDAY', closeTime: { hours: 24 } },
  ] });
  assert.deepEqual(rows[5], { day: 'friday', open: '8:00 AM', close: '12:00 AM' });
  assert.deepEqual(rows[6], { day: 'saturday', open: '8:00 AM', close: '12:00 AM' });
  assert.deepEqual(rows[0], { day: 'sunday', open: '12:00 AM', close: '12:00 AM' });
});

test('fromGoogleRegularHours merges split periods (earliest open, latest close)', () => {
  const rows = fromGoogleRegularHours({ periods: [
    { openDay: 'TUESDAY', openTime: { hours: 13 }, closeDay: 'TUESDAY', closeTime: { hours: 18 } },
    { openDay: 'TUESDAY', openTime: { hours: 7, minutes: 15 }, closeDay: 'TUESDAY', closeTime: { hours: 11 } },
  ] });
  assert.deepEqual(rows[2], { day: 'tuesday', open: '7:15 AM', close: '6:00 PM', split: true });
});

test('regular hours round-trip: default schedule, minutes, midnight', () => {
  const samples = [
    defaultStoreHours(),
    [
      { day: 'sunday', closed: true },
      { day: 'monday', open: '6:30 AM', close: '7:30 PM' },
      { day: 'tuesday', open: '7:45 AM', close: '12:00 AM' },
      { day: 'wednesday', open: '12:00 AM', close: '12:00 AM' },
      { day: 'thursday', open: '5:00 PM', close: '2:00 AM' },
      { day: 'friday', open: '12:00 PM', close: '11:59 PM' },
      { day: 'saturday', closed: true },
    ],
  ];
  for (const rows of samples) {
    const back = fromGoogleRegularHours(toGoogleRegularHours(rows));
    assert.deepEqual(back, rows);
    assert.ok(hoursEqual(back, rows));
  }
});

// ── Special hours ────────────────────────────────────────────────────────

test('toGoogleSpecialHours maps closed and open dates', () => {
  const result = toGoogleSpecialHours([
    { date: '2026-12-25', closed: true, note: 'Christmas' },
    { date: '2026-12-24', open: '9:00 AM', close: '3:30 PM' },
    { date: '2026-12-31', open: '8:00 AM', close: '12:00 AM' },
  ]);
  assert.deepEqual(result.specialHourPeriods, [
    { startDate: { year: 2026, month: 12, day: 24 }, openTime: { hours: 9, minutes: 0 }, closeTime: { hours: 15, minutes: 30 }, closed: false },
    { startDate: { year: 2026, month: 12, day: 25 }, closed: true },
    { startDate: { year: 2026, month: 12, day: 31 }, openTime: { hours: 8, minutes: 0 }, closeTime: { hours: 24, minutes: 0 }, closed: false },
  ]);
  assert.throws(() => toGoogleSpecialHours([{ date: '12/25/2026', closed: true }]), err => err.code === 'GOOGLE_BUSINESS_VALIDATION');
});

test('toGoogleSpecialHours sets endDate for overnight close', () => {
  const { specialHourPeriods } = toGoogleSpecialHours([{ date: '2026-12-31', open: '6:00 PM', close: '2:00 AM' }]);
  assert.deepEqual(specialHourPeriods[0].endDate, { year: 2027, month: 1, day: 1 });
  assert.deepEqual(specialHourPeriods[0].closeTime, { hours: 2, minutes: 0 });
});

test('fromGoogleSpecialHours maps periods and expands closed ranges', () => {
  const rows = fromGoogleSpecialHours({ specialHourPeriods: [
    { startDate: { year: 2026, month: 12, day: 31 }, endDate: { year: 2027, month: 1, day: 1 }, closed: true },
    { startDate: { year: 2026, month: 11, day: 26 }, openTime: { hours: 9 }, closeTime: { hours: 15 } },
  ] });
  assert.deepEqual(rows, [
    { date: '2026-11-26', open: '9:00 AM', close: '3:00 PM' },
    { date: '2026-12-31', closed: true },
    { date: '2027-01-01', closed: true },
  ]);
  assert.deepEqual(fromGoogleSpecialHours(undefined), []);
});

test('special hours round-trip (notes are dropped)', () => {
  const rows = [
    { date: '2026-07-04', open: '10:00 AM', close: '2:30 PM' },
    { date: '2026-12-25', closed: true },
    { date: '2026-12-31', open: '8:00 AM', close: '12:00 AM' },
  ];
  assert.deepEqual(fromGoogleSpecialHours(toGoogleSpecialHours(rows)), rows);
  assert.deepEqual(
    fromGoogleSpecialHours(toGoogleSpecialHours([{ date: '2026-12-25', closed: true, note: 'Xmas' }])),
    [{ date: '2026-12-25', closed: true }],
  );
});

// ── hoursEqual ───────────────────────────────────────────────────────────

test('hoursEqual ignores order, formatting and split flag but catches changes', () => {
  const a = defaultStoreHours();
  const b = [...defaultStoreHours()].reverse().map(row => (row.open ? { ...row, open: row.open.toLowerCase() } : row));
  assert.equal(hoursEqual(a, b), true);
  assert.equal(hoursEqual(a, a.map(row => (row.day === 'monday' ? { ...row, split: true } : row))), true);
  assert.equal(hoursEqual(a, a.map(row => (row.day === 'monday' ? { ...row, close: '5:30 PM' } : row))), false);
  assert.equal(hoursEqual(a, a.map(row => (row.day === 'tuesday' ? { day: 'tuesday', open: '8:00 AM', close: '5:00 PM' } : row))), false);
  // A missing day counts as closed.
  assert.equal(hoursEqual(a.filter(row => row.day !== 'tuesday'), a), true);
});
