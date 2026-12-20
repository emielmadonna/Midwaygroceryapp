// Two-way store-hours sync with Google Business Profile (what Google Maps and
// Search show), plus fuel-type attributes.
//
// Sync rule (three-way merge against the last synced snapshot), applied to the
// weekly hours and to upcoming holiday/special hours:
//   only the website changed  -> push to Google
//   only Google changed       -> pull into the website
//   both changed              -> the website wins (pushed) and the conflict is logged
// The cron runs it every few hours; public page loads also trigger it when the
// last check is older than SYNC_STALE_MS, so edits made in Google show up fast.
// The refresh token is stored encrypted; access tokens live only in memory.

import crypto from 'node:crypto';

import {
  buildGoogleAuthUrl,
  createGoogleBusinessClient,
  exchangeGoogleCode,
  findFuelAttributes,
  fromGoogleRegularHours,
  fromGoogleSpecialHours,
  hoursEqual,
  parseClockTime,
  refreshGoogleAccessToken,
} from './google-business-api.js';
import { decryptProviderSecret, encryptProviderSecret, normalizeProviderConnection } from './provider-connections.js';
import { dateInTimezone, normalizeSpecialHours } from './site-content.js';

const PROVIDER_KEY = 'google_business';
const SYNC_STALE_MS = 10 * 60 * 1000;

function clockKey(value) {
  try { return String(parseClockTime(value)); } catch { return String(value); }
}

// Upcoming special hours as one comparable string.
export function specialHoursKey(rows = [], today = '') {
  return (rows || [])
    .filter(row => row?.date && row.date >= today)
    .map(row => (row.closed || !row.open || !row.close ? `${row.date}:closed` : `${row.date}:${clockKey(row.open)}-${clockKey(row.close)}`))
    .sort()
    .join('|');
}

export function googleBusinessConfigFromEnv(env = {}) {
  const clientId = String(env.GOOGLE_BUSINESS_CLIENT_ID || env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = String(env.GOOGLE_BUSINESS_CLIENT_SECRET || env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
  const redirectUri = String(env.GOOGLE_BUSINESS_REDIRECT_URI || '').trim();
  const missing = [
    !clientId && 'GOOGLE_BUSINESS_CLIENT_ID',
    !clientSecret && 'GOOGLE_BUSINESS_CLIENT_SECRET',
  ].filter(Boolean);
  return { clientId, clientSecret, redirectUri, configured: missing.length === 0, missing };
}

export function createGoogleBusinessService({
  store,
  siteContent = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  timezone = 'America/Los_Angeles',
} = {}) {
  if (!store) throw new Error('Google Business service requires a store.');
  let accessTokenCache = null;
  let inflight = null;
  const today = () => dateInTimezone(now(), timezone);

  const platform = () => googleBusinessConfigFromEnv(env);

  async function readConnection() {
    const raw = await store.getProviderConnection?.({ tenantId: store.tenantId || 'midway', locationId: store.locationId || 'plain', providerKey: PROVIDER_KEY });
    return raw ? normalizeProviderConnection(raw) : null;
  }

  async function writeConnection(patch = {}) {
    const existing = await readConnection();
    return store.upsertProviderConnection?.({
      tenantId: store.tenantId || 'midway',
      locationId: store.locationId || 'plain',
      providerKey: PROVIDER_KEY,
      providerKind: 'maps',
      status: patch.status ?? existing?.status ?? 'not_connected',
      publicConfig: { ...(existing?.publicConfig || {}), ...(patch.publicConfig || {}) },
      encryptedCredentials: patch.encryptedCredentials ?? existing?.encryptedCredentials ?? {},
      scopes: existing?.scopes ?? [],
      externalAccountId: patch.externalAccountId ?? existing?.externalAccountId ?? null,
      externalLocationId: patch.externalLocationId ?? existing?.externalLocationId ?? null,
      lastSyncAt: patch.lastSyncAt ?? existing?.lastSyncAt ?? null,
      errorMessage: patch.errorMessage === undefined ? existing?.errorMessage ?? null : patch.errorMessage,
      updatedBy: patch.updatedBy ?? 'google-business',
    });
  }

  async function accessToken() {
    if (accessTokenCache && accessTokenCache.expiresAt > now().getTime() + 60_000) return accessTokenCache.token;
    const connection = await readConnection();
    const ciphertext = connection?.encryptedCredentials?.refreshTokenCiphertext;
    if (!ciphertext) throw serviceError('GOOGLE_BUSINESS_NOT_CONNECTED', 'Google Business Profile is not connected yet. Connect it under Connections.', 409);
    const { clientId, clientSecret } = platform();
    try {
      const refreshed = await refreshGoogleAccessToken({ clientId, clientSecret, refreshToken: decryptProviderSecret(ciphertext, env), fetchImpl, now });
      accessTokenCache = { token: refreshed.accessToken, expiresAt: new Date(refreshed.expiresAt).getTime() };
      return refreshed.accessToken;
    } catch (error) {
      if (error.code === 'GOOGLE_BUSINESS_AUTH') {
        await writeConnection({ status: 'expired', errorMessage: 'Google access was revoked or expired. Reconnect Google Business Profile.' });
      }
      throw error;
    }
  }

  async function client() {
    return createGoogleBusinessClient({ accessToken: await accessToken(), fetchImpl });
  }

  async function locationName() {
    const connection = await readConnection();
    const name = connection?.externalLocationId;
    if (!name) throw serviceError('GOOGLE_BUSINESS_LOCATION_REQUIRED', 'Pick which Google listing is Midway under Connections.', 409);
    return name;
  }

  async function ourHours() {
    const hours = await store.listStoreHours();
    const content = siteContent ? await siteContent.load().catch(() => null) : null;
    const today = dateInTimezone(now(), timezone);
    const specialHours = (content?.specialHours || []).filter(row => row.date >= today);
    return { hours, specialHours };
  }

  async function recordSync(result) {
    await writeConnection({
      lastSyncAt: now().toISOString(),
      errorMessage: result.ok === false ? result.error : null,
      status: result.ok === false && result.code === 'GOOGLE_BUSINESS_AUTH' ? 'expired' : 'connected',
      publicConfig: {
        lastSync: { at: now().toISOString(), direction: result.direction, ok: result.ok !== false, detail: result.detail || result.error || null },
        ...(result.snapshot ? { syncedHours: result.snapshot } : {}),
        ...(typeof result.specialSnapshot === 'string' ? { syncedSpecialHours: result.specialSnapshot } : {}),
      },
    });
    return result;
  }

  const service = {
    async status() {
      const connection = await readConnection();
      const config = platform();
      return {
        configured: config.configured,
        missing: config.missing,
        status: connection?.encryptedCredentials?.refreshTokenCiphertext ? connection.status : 'not_connected',
        locationName: connection?.externalLocationId || null,
        locationTitle: connection?.publicConfig?.locationTitle || null,
        locationChoices: connection?.externalLocationId ? [] : connection?.publicConfig?.locationChoices || [],
        lastSync: connection?.publicConfig?.lastSync || null,
        lastSyncAt: connection?.lastSyncAt || null,
        errorMessage: connection?.errorMessage || null,
      };
    },

    async startAuth({ redirectUri } = {}) {
      const config = platform();
      if (!config.configured) {
        throw serviceError('GOOGLE_BUSINESS_NOT_CONFIGURED', `Google sign-in is not set up on the server yet (missing ${config.missing.join(', ')}).`, 409);
      }
      const state = crypto.randomBytes(16).toString('base64url');
      await writeConnection({ status: 'connecting', publicConfig: { pendingState: state } });
      return { authorizationUrl: buildGoogleAuthUrl({ clientId: config.clientId, redirectUri: config.redirectUri || redirectUri, state }) };
    },

    async completeAuth({ code, state, redirectUri, actor } = {}) {
      const config = platform();
      const connection = await readConnection();
      if (!state || state !== connection?.publicConfig?.pendingState) {
        throw serviceError('GOOGLE_BUSINESS_STATE', 'That Google sign-in link expired. Click Connect Google again.', 400);
      }
      const token = await exchangeGoogleCode({ clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri || redirectUri, code, fetchImpl, now });
      if (!token.refreshToken) {
        throw serviceError('GOOGLE_BUSINESS_NO_REFRESH', 'Google did not grant offline access. Remove Midway from your Google account permissions and connect again.', 400);
      }
      accessTokenCache = { token: token.accessToken, expiresAt: new Date(token.expiresAt).getTime() };
      // Keep the sign-in first: listing locations can fail (for example while
      // Google has not yet granted API quota), and that should not undo it.
      await writeConnection({
        status: 'connected',
        encryptedCredentials: { refreshTokenCiphertext: encryptProviderSecret(token.refreshToken, env) },
        errorMessage: null,
        updatedBy: actor?.email || 'owner',
        publicConfig: { pendingState: null, syncedHours: null },
      });
      const found = await service.findLocations();
      return { ...(await service.status()), locationsFound: found.count, ...(found.error ? { warning: found.error } : {}) };
    },

    // Lists the Google listings this sign-in can manage; picks the only one.
    async findLocations() {
      try {
        const api = await client();
        const choices = [];
        for (const account of await api.listAccounts()) {
          for (const location of await api.listLocations(account.name)) {
            choices.push({ accountName: account.name, locationName: location.name, title: location.title || location.name, address: formatAddress(location.storefrontAddress) });
          }
        }
        const only = choices.length === 1 ? choices[0] : null;
        await writeConnection({
          externalAccountId: only?.accountName ?? null,
          externalLocationId: only?.locationName ?? null,
          errorMessage: choices.length ? null : 'This Google account manages no Business Profile listings.',
          publicConfig: { locationChoices: only ? [] : choices, locationTitle: only?.title ?? null },
        });
        return { count: choices.length };
      } catch (error) {
        const waiting = /\b429\b|quota/i.test(error.message || '');
        const message = waiting
          ? 'Signed in. Waiting for Google to approve Business Profile API access for this project; hours sync starts on its own once it does.'
          : error.message;
        await writeConnection({ errorMessage: message });
        return { count: 0, error: message };
      }
    },

    async selectLocation({ locationName: chosen, actor } = {}) {
      const connection = await readConnection();
      const choice = (connection?.publicConfig?.locationChoices || []).find(item => item.locationName === chosen);
      if (!choice) throw serviceError('GOOGLE_BUSINESS_LOCATION_UNKNOWN', 'That listing is not one of your Google locations.', 400);
      await writeConnection({ externalAccountId: choice.accountName, externalLocationId: choice.locationName, updatedBy: actor?.email, publicConfig: { locationTitle: choice.title, locationChoices: [], syncedHours: null } });
      return service.status();
    },

    async disconnect({ actor } = {}) {
      accessTokenCache = null;
      await writeConnection({ status: 'not_connected', encryptedCredentials: {}, externalAccountId: null, externalLocationId: null, errorMessage: null, updatedBy: actor?.email, publicConfig: { locationTitle: null, locationChoices: [], syncedHours: null, lastSync: null } });
      return service.status();
    },

    async readGoogleHours() {
      const location = await (await client()).getLocation(await locationName());
      const today = dateInTimezone(now(), timezone);
      return {
        title: location.title,
        hours: fromGoogleRegularHours(location.regularHours),
        specialHours: fromGoogleSpecialHours(location.specialHours).filter(row => row.date >= today),
      };
    },

    async pushHours() {
      try {
        const ours = await ourHours();
        await (await client()).updateHours(await locationName(), { hours: ours.hours, specialHours: ours.specialHours });
        return recordSync({ ok: true, direction: 'push', detail: 'Google now shows the website hours.', snapshot: ours.hours, specialSnapshot: specialHoursKey(ours.specialHours, today()) });
      } catch (error) {
        return recordSync({ ok: false, direction: 'push', error: error.message, code: error.code });
      }
    },

    async pullHours() {
      try {
        const google = await service.readGoogleHours();
        await store.updateStoreHours(google.hours);
        if (siteContent) {
          const day = today();
          await siteContent.update(draft => {
            // Keep past rows and notes for dates Google still lists; take Google's upcoming dates.
            const notes = new Map((draft.specialHours || []).map(row => [row.date, row.note]));
            const past = (draft.specialHours || []).filter(row => row.date < day);
            draft.specialHours = normalizeSpecialHours([
              ...past,
              ...google.specialHours.map(row => ({ ...row, ...(notes.get(row.date) ? { note: notes.get(row.date) } : {}) })),
            ]);
            return draft;
          }, { email: 'google-sync' });
        }
        return recordSync({ ok: true, direction: 'pull', detail: 'The website now shows the Google hours.', snapshot: google.hours, specialSnapshot: specialHoursKey(google.specialHours, today()) });
      } catch (error) {
        return recordSync({ ok: false, direction: 'pull', error: error.message, code: error.code });
      }
    },

    // Called by the cron and the "Sync now" button.
    async sync() {
      const connection = await readConnection();
      if (!connection?.encryptedCredentials?.refreshTokenCiphertext) {
        return { ok: true, direction: 'skipped', detail: 'Google Business Profile is not connected.' };
      }
      if (!connection.externalLocationId) {
        // Signed in but no listing yet (e.g. API access was pending): try again.
        const found = await service.findLocations();
        if (!(await readConnection())?.externalLocationId) {
          return { ok: false, direction: 'skipped', detail: found.error || 'Pick which Google listing is Midway under Connections.' };
        }
        return service.sync();
      }
      try {
        const [ours, google] = await Promise.all([ourHours(), service.readGoogleHours()]);
        const day = today();
        const oursSpecial = specialHoursKey(ours.specialHours, day);
        const googleSpecial = specialHoursKey(google.specialHours, day);
        if (hoursEqual(ours.hours, google.hours) && oursSpecial === googleSpecial) {
          return recordSync({ ok: true, direction: 'check', detail: 'Google and the website match.', snapshot: ours.hours, specialSnapshot: oursSpecial });
        }
        const snapshot = connection.publicConfig?.syncedHours;
        // Drop dates that have passed from the stored key so they never count as a change.
        const specialSnapshot = typeof connection.publicConfig?.syncedSpecialHours === 'string'
          ? connection.publicConfig.syncedSpecialHours.split('|').filter(item => item && item.slice(0, 10) >= day).join('|')
          : null;
        const oursChanged = !snapshot || !hoursEqual(ours.hours, snapshot) || (specialSnapshot !== null && oursSpecial !== specialSnapshot);
        const googleChanged = snapshot
          ? !hoursEqual(google.hours, snapshot) || (specialSnapshot !== null && googleSpecial !== specialSnapshot)
          : false;
        if (googleChanged && !oursChanged) return service.pullHours();
        const result = await service.pushHours();
        if (googleChanged && oursChanged) result.conflict = 'Both changed since the last sync; kept the website hours and updated Google.';
        return result;
      } catch (error) {
        return recordSync({ ok: false, direction: 'check', error: error.message, code: error.code });
      }
    },

    // Public page loads call this: runs sync() at most once per SYNC_STALE_MS,
    // and never makes the visitor wait longer than waitMs.
    async syncIfStale({ waitMs = 2500 } = {}) {
      const connection = await readConnection().catch(() => null);
      if (!connection?.encryptedCredentials?.refreshTokenCiphertext || !connection.externalLocationId) return null;
      const last = connection.lastSyncAt ? new Date(connection.lastSyncAt).getTime() : 0;
      if (now().getTime() - last < SYNC_STALE_MS) return null;
      if (!inflight) {
        inflight = service.sync().finally(() => { inflight = null; });
      }
      return Promise.race([inflight.catch(() => null), new Promise(resolve => setTimeout(() => resolve(null), waitMs))]);
    },

    // After an edit on the website/chat: push right away when connected.
    async afterLocalHoursChange() {
      const connection = await readConnection();
      if (!connection?.encryptedCredentials?.refreshTokenCiphertext || !connection.externalLocationId) return null;
      return service.pushHours();
    },

    async pushFuelTypes({ fuel } = {}) {
      const connection = await readConnection();
      if (!connection?.encryptedCredentials?.refreshTokenCiphertext || !connection.externalLocationId) return null;
      try {
        const api = await client();
        const name = connection.externalLocationId;
        const location = await api.getLocation(name, 'name,categories');
        const categoryName = location.categories?.primaryCategory?.name;
        if (!categoryName) return { ok: false, error: 'The Google listing has no primary category.' };
        const definitions = findFuelAttributes(await api.listAttributeDefinitions({ categoryName }));
        const wanted = new Set(fuel?.types || []);
        const attributes = definitions
          .map(definition => {
            const id = `${definition.parent || definition.name || ''} ${definition.displayName || ''}`.toLowerCase();
            const type = /diesel/.test(id) ? 'diesel' : /premium/.test(id) ? 'premium' : /unleaded|gasoline|regular/.test(id) ? 'unleaded' : /pay at (the )?pump/.test(id) ? 'payAtPump' : null;
            if (!type) return null;
            const value = type === 'payAtPump' ? fuel?.open24h !== false : wanted.has(type);
            return { name: definition.parent || definition.name, valueType: 'BOOL', values: [value] };
          })
          .filter(Boolean);
        if (!attributes.length) {
          return { ok: false, error: 'Google does not offer fuel-type options for this listing’s category. Add “Diesel” and “Unleaded” under Edit profile › More in Google Business Profile, or set the category to “Gas station”.' };
        }
        await api.updateAttributes(name, attributes);
        return { ok: true, updated: attributes.map(item => item.name) };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    },
  };
  return service;
}

function formatAddress(address = {}) {
  return [...(address.addressLines || []), address.locality, address.administrativeArea].filter(Boolean).join(', ');
}

function serviceError(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

export function registerGoogleBusinessTools(registry, { googleBusiness } = {}) {
  if (!registry || !googleBusiness) return;
  registry.register({
    name: 'google_business_status',
    description: 'Check the Google Business Profile (Google Maps / Search listing) connection: which listing is linked, when hours last synced, and any error.',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => googleBusiness.status(),
  });
  registry.register({
    name: 'compare_google_hours',
    description: 'Read the hours Google Maps currently shows for Midway, to compare with the website hours.',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => googleBusiness.readGoogleHours(),
  });
  registry.register({
    name: 'sync_google_hours',
    description: 'Sync store hours between the website and Google Maps now. Whichever side changed since the last sync wins; if both changed, the website hours are kept and pushed to Google. Hours edits already sync automatically, so use this only when asked or after a reported mismatch.',
    requiredScope: 'owner',
    sideEffect: 'mutation',
    auditTarget: { type: 'provider_connection', id: 'google_business' },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => googleBusiness.sync(),
  });
}
