// ─────────────────────────────────────────────────────────────────────────
// Google Business Profile client — plain `fetch`, no googleapis dependency.
//
// Two-way sync of store hours (regular + special/holiday), the business
// description and fuel attributes (diesel / unleaded) between our backend and
// Google Business Profile.
//
// Our hours format (see default-hours.js):
//   [{ day: 'sunday', open: '8:00 AM', close: '7:00 PM' }, { day, closed: true }, ...]
// Our special hours format:
//   [{ date: 'YYYY-MM-DD', closed: true, note? }, { date, open, close, note? }]
// ─────────────────────────────────────────────────────────────────────────

export const GOOGLE_BUSINESS_SCOPE = 'https://www.googleapis.com/auth/business.manage';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_ACCOUNT_API = 'https://mybusinessaccountmanagement.googleapis.com/v1';
export const GOOGLE_BUSINESS_INFO_API = 'https://mybusinessbusinessinformation.googleapis.com/v1';

export const GOOGLE_DESCRIPTION_MAX_LENGTH = 750;
export const DEFAULT_LOCATION_READ_MASK = 'name,title,regularHours,specialHours,profile,categories';
export const LIST_LOCATIONS_READ_MASK = 'name,title,storefrontAddress,regularHours,specialHours,profile,categories';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const GOOGLE_DAYS = DAYS.map(day => day.toUpperCase());
const MAX_PAGES = 50;
const FUEL_PATTERN = /diesel|unleaded|gasoline|fuel|pay[\s_-]*at[\s_-]*pump/i;

// ── Errors ───────────────────────────────────────────────────────────────

function googleError(message, { code = 'GOOGLE_BUSINESS_ERROR', statusCode, details } = {}) {
  const error = new Error(message);
  error.code = code;
  if (statusCode !== undefined) error.statusCode = statusCode;
  if (details !== undefined) error.details = details;
  return error;
}

function codeForStatus(status) {
  if (status === 401 || status === 403) return 'GOOGLE_BUSINESS_AUTH';
  if (status === 404) return 'GOOGLE_BUSINESS_NOT_FOUND';
  if (status === 429) return 'GOOGLE_BUSINESS_RATE_LIMIT';
  return 'GOOGLE_BUSINESS_ERROR';
}

function googleErrorMessage(body, status) {
  const err = body?.error;
  if (err && typeof err === 'object' && err.message) return String(err.message);
  if (body?.error_description) return String(body.error_description);
  if (typeof err === 'string') return err;
  return `HTTP ${status}`;
}

async function readJson(response) {
  if (response.status === 204) return {};
  const text = await response.text().catch(() => '');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

// ── OAuth ────────────────────────────────────────────────────────────────

export function buildGoogleAuthUrl({ clientId, redirectUri, state, scope = GOOGLE_BUSINESS_SCOPE } = {}) {
  if (!clientId) throw googleError('Google client ID is required.', { code: 'GOOGLE_BUSINESS_CONFIG' });
  if (!redirectUri) throw googleError('Google redirect URI is required.', { code: 'GOOGLE_BUSINESS_CONFIG' });
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scope);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  if (state) url.searchParams.set('state', state);
  return url.toString();
}

async function postToken(params, { fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(params).toString(),
  });
  const body = await readJson(response);
  if (!response.ok) {
    // invalid_grant / invalid_client come back as 400/401 and mean re-auth is needed.
    const authFailure = response.status === 401 || response.status === 403
      || body?.error === 'invalid_grant' || body?.error === 'invalid_client' || body?.error === 'unauthorized_client';
    throw googleError(`Google token request failed: ${googleErrorMessage(body, response.status)}`, {
      code: authFailure ? 'GOOGLE_BUSINESS_AUTH' : codeForStatus(response.status),
      statusCode: response.status,
      details: body,
    });
  }
  if (!body.access_token) {
    throw googleError('Google token response did not include an access token.', { statusCode: response.status });
  }
  const expiresIn = Number(body.expires_in) || 3600;
  const result = {
    accessToken: body.access_token,
    expiresAt: new Date(now().getTime() + expiresIn * 1000).toISOString(),
    scope: body.scope || '',
  };
  if (body.refresh_token) result.refreshToken = body.refresh_token;
  return result;
}

export async function exchangeGoogleCode({ clientId, clientSecret, redirectUri, code, fetchImpl, now } = {}) {
  if (!clientId || !clientSecret) throw googleError('Google client ID and secret are required.', { code: 'GOOGLE_BUSINESS_CONFIG' });
  if (!code) throw googleError('Google authorization code is required.', { code: 'GOOGLE_BUSINESS_CONFIG' });
  return postToken({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri || '',
  }, { fetchImpl, now });
}

export async function refreshGoogleAccessToken({ clientId, clientSecret, refreshToken, fetchImpl, now } = {}) {
  if (!clientId || !clientSecret) throw googleError('Google client ID and secret are required.', { code: 'GOOGLE_BUSINESS_CONFIG' });
  if (!refreshToken) throw googleError('Google refresh token is required.', { code: 'GOOGLE_BUSINESS_AUTH' });
  return postToken({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  }, { fetchImpl, now });
}

// ── API client ───────────────────────────────────────────────────────────

function resourceName(name, label) {
  const value = String(name ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!value) throw googleError(`${label} is required.`, { code: 'GOOGLE_BUSINESS_VALIDATION' });
  return value;
}

function attributeName(name) {
  const value = String(name ?? '').trim();
  if (!value) throw googleError('Attribute name is required.', { code: 'GOOGLE_BUSINESS_VALIDATION' });
  return value.startsWith('attributes/') ? value : `attributes/${value}`;
}

export function createGoogleBusinessClient({ accessToken, fetchImpl = globalThis.fetch } = {}) {
  if (!accessToken) throw googleError('Google access token is required.', { code: 'GOOGLE_BUSINESS_AUTH' });

  async function request(url, { method = 'GET', body } = {}) {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(url.toString(), init);
    const data = await readJson(response);
    if (!response.ok) {
      throw googleError(`Google Business Profile API error (${response.status}): ${googleErrorMessage(data, response.status)}`, {
        code: codeForStatus(response.status),
        statusCode: response.status,
        details: data,
      });
    }
    return data;
  }

  async function paginate(buildUrl, key) {
    const items = [];
    let pageToken;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = buildUrl();
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const data = await request(url);
      items.push(...(Array.isArray(data[key]) ? data[key] : []));
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    return items;
  }

  return {
    listAccounts() {
      return paginate(() => new URL(`${GOOGLE_ACCOUNT_API}/accounts`), 'accounts');
    },

    listLocations(accountName) {
      const account = resourceName(accountName, 'Account name');
      return paginate(() => {
        const url = new URL(`${GOOGLE_BUSINESS_INFO_API}/${account}/locations`);
        url.searchParams.set('readMask', LIST_LOCATIONS_READ_MASK);
        url.searchParams.set('pageSize', '100');
        return url;
      }, 'locations');
    },

    getLocation(locationName, readMask = DEFAULT_LOCATION_READ_MASK) {
      const location = resourceName(locationName, 'Location name');
      const url = new URL(`${GOOGLE_BUSINESS_INFO_API}/${location}`);
      url.searchParams.set('readMask', readMask);
      return request(url);
    },

    updateHours(locationName, { hours, specialHours } = {}) {
      const location = resourceName(locationName, 'Location name');
      const mask = [];
      const body = {};
      if (hours !== undefined && hours !== null) {
        mask.push('regularHours');
        body.regularHours = Array.isArray(hours) ? toGoogleRegularHours(hours) : hours;
      }
      if (specialHours !== undefined && specialHours !== null) {
        mask.push('specialHours');
        body.specialHours = Array.isArray(specialHours) ? toGoogleSpecialHours(specialHours) : specialHours;
      }
      if (!mask.length) {
        throw googleError('updateHours needs hours and/or specialHours.', { code: 'GOOGLE_BUSINESS_VALIDATION' });
      }
      const url = new URL(`${GOOGLE_BUSINESS_INFO_API}/${location}`);
      url.searchParams.set('updateMask', mask.join(','));
      return request(url, { method: 'PATCH', body });
    },

    updateDescription(locationName, description) {
      const location = resourceName(locationName, 'Location name');
      validateDescription(description);
      const url = new URL(`${GOOGLE_BUSINESS_INFO_API}/${location}`);
      url.searchParams.set('updateMask', 'profile.description');
      return request(url, { method: 'PATCH', body: { profile: { description } } });
    },

    async listAttributeDefinitions({ categoryName, regionCode = 'US', languageCode = 'en' } = {}) {
      if (!categoryName) throw googleError('categoryName is required.', { code: 'GOOGLE_BUSINESS_VALIDATION' });
      return paginate(() => {
        const url = new URL(`${GOOGLE_BUSINESS_INFO_API}/attributes`);
        url.searchParams.set('categoryName', categoryName);
        url.searchParams.set('regionCode', regionCode);
        url.searchParams.set('languageCode', languageCode);
        return url;
      }, 'attributeMetadata');
    },

    getAttributes(locationName) {
      const location = resourceName(locationName, 'Location name');
      return request(new URL(`${GOOGLE_BUSINESS_INFO_API}/${location}/attributes`));
    },

    updateAttributes(locationName, attributes) {
      const location = resourceName(locationName, 'Location name');
      if (!Array.isArray(attributes) || attributes.length === 0) {
        throw googleError('updateAttributes needs a non-empty attributes array.', { code: 'GOOGLE_BUSINESS_VALIDATION' });
      }
      const normalized = attributes.map(attr => ({ ...attr, name: attributeName(attr?.name) }));
      const url = new URL(`${GOOGLE_BUSINESS_INFO_API}/${location}/attributes`);
      url.searchParams.set('attributeMask', normalized.map(attr => attr.name).join(','));
      return request(url, {
        method: 'PATCH',
        body: { name: `${location}/attributes`, attributes: normalized },
      });
    },
  };
}

export function validateDescription(description) {
  if (typeof description !== 'string') {
    throw googleError('Business description must be a string.', { code: 'GOOGLE_BUSINESS_VALIDATION' });
  }
  if (description.length > GOOGLE_DESCRIPTION_MAX_LENGTH) {
    throw googleError(
      `Business description is ${description.length} characters; Google allows at most ${GOOGLE_DESCRIPTION_MAX_LENGTH}.`,
      { code: 'GOOGLE_BUSINESS_VALIDATION' },
    );
  }
  return true;
}

// BOOL attribute definitions that look fuel-related (diesel, unleaded, pay at pump…).
export function findFuelAttributes(definitions) {
  const list = Array.isArray(definitions) ? definitions : (definitions?.attributeMetadata ?? []);
  return list.filter(def => {
    if (!def || def.valueType !== 'BOOL' || def.deprecated) return false;
    const id = def.parent || def.name || def.attributeId || def.id || '';
    return FUEL_PATTERN.test(String(id)) || FUEL_PATTERN.test(String(def.displayName || ''));
  });
}

// ── Time helpers ─────────────────────────────────────────────────────────

// '8:00 AM' → minutes since midnight (0..1439). Returns null if unparseable.
export function parseClockTime(value) {
  const match = /^\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?\s*$/i.exec(String(value ?? ''));
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  if (hours < 1 || hours > 12 || minutes > 59) return null;
  const pm = match[3].toLowerCase() === 'p';
  if (hours === 12) hours = 0;
  if (pm) hours += 12;
  return hours * 60 + minutes;
}

export function formatClockTime(totalMinutes) {
  const minutesInDay = ((totalMinutes % 1440) + 1440) % 1440;
  const hours24 = Math.floor(minutesInDay / 60);
  const minutes = minutesInDay % 60;
  const suffix = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

function toTimeOfDay(totalMinutes) {
  return { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 };
}

function fromTimeOfDay(time) {
  return (Number(time?.hours) || 0) * 60 + (Number(time?.minutes) || 0);
}

function requireTime(value, label) {
  const minutes = parseClockTime(value);
  if (minutes === null) {
    throw googleError(`Invalid ${label} time "${value}". Use a format like "8:00 AM".`, { code: 'GOOGLE_BUSINESS_VALIDATION' });
  }
  return minutes;
}

// Open/close minutes → Google times. Close at midnight (or a close at/before
// open, i.e. past midnight) is expressed per Google docs: closeTime 24:00 on the
// same day for midnight, or the next day's time for later overnight closes.
function toGoogleSpan(openValue, closeValue) {
  const open = requireTime(openValue, 'open');
  const close = requireTime(closeValue, 'close');
  const openTime = toTimeOfDay(open);
  if (close === 0) return { openTime, closeTime: { hours: 24, minutes: 0 }, nextDay: false };
  if (close <= open) return { openTime, closeTime: toTimeOfDay(close), nextDay: true };
  return { openTime, closeTime: toTimeOfDay(close), nextDay: false };
}

// ── Regular hours ────────────────────────────────────────────────────────

function dayIndex(day) {
  const index = DAYS.indexOf(String(day ?? '').trim().toLowerCase());
  if (index === -1) throw googleError(`Unknown day "${day}".`, { code: 'GOOGLE_BUSINESS_VALIDATION' });
  return index;
}

export function toGoogleRegularHours(rows = []) {
  const periods = [];
  const sorted = [...rows].sort((a, b) => dayIndex(a.day) - dayIndex(b.day));
  for (const row of sorted) {
    const index = dayIndex(row.day);
    if (row.closed || !row.open || !row.close) continue;
    const { openTime, closeTime, nextDay } = toGoogleSpan(row.open, row.close);
    periods.push({
      openDay: GOOGLE_DAYS[index],
      openTime,
      closeDay: GOOGLE_DAYS[nextDay ? (index + 1) % 7 : index],
      closeTime,
    });
  }
  return { periods };
}

export function fromGoogleRegularHours(regularHours) {
  const byDay = new Map();
  for (const period of regularHours?.periods ?? []) {
    const openIndex = GOOGLE_DAYS.indexOf(String(period.openDay || '').toUpperCase());
    if (openIndex === -1) continue;
    const closeIndex = GOOGLE_DAYS.indexOf(String(period.closeDay || period.openDay).toUpperCase());
    const open = fromTimeOfDay(period.openTime);
    let close = fromTimeOfDay(period.closeTime);
    // Close on a later day (past midnight) sorts after any same-day close.
    if (closeIndex !== -1 && closeIndex !== openIndex) close += 1440;
    else if (close <= open) close += 1440;
    const list = byDay.get(openIndex) ?? [];
    list.push({ open, close });
    byDay.set(openIndex, list);
  }

  return DAYS.map((day, index) => {
    const spans = byDay.get(index);
    if (!spans?.length) return { day, closed: true };
    const open = Math.min(...spans.map(span => span.open));
    const close = Math.max(...spans.map(span => span.close));
    const row = { day, open: formatClockTime(open), close: formatClockTime(close) };
    if (spans.length > 1) row.split = true;
    return row;
  });
}

// ── Special hours ────────────────────────────────────────────────────────

function parseIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) throw googleError(`Invalid date "${value}". Use YYYY-MM-DD.`, { code: 'GOOGLE_BUSINESS_VALIDATION' });
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function formatIsoDate({ year, month, day }) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDays(date, count) {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + count));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function compareDates(a, b) {
  return (a.year - b.year) || (a.month - b.month) || (a.day - b.day);
}

export function toGoogleSpecialHours(rows = []) {
  const specialHourPeriods = [];
  const sorted = [...rows].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  for (const row of sorted) {
    const startDate = parseIsoDate(row.date);
    if (row.closed || !row.open || !row.close) {
      specialHourPeriods.push({ startDate, closed: true });
      continue;
    }
    const { openTime, closeTime, nextDay } = toGoogleSpan(row.open, row.close);
    const period = { startDate, openTime, closeTime, closed: false };
    if (nextDay) period.endDate = addDays(startDate, 1);
    specialHourPeriods.push(period);
  }
  return { specialHourPeriods };
}

export function fromGoogleSpecialHours(specialHours) {
  const rows = [];
  for (const period of specialHours?.specialHourPeriods ?? []) {
    if (!period?.startDate) continue;
    const start = period.startDate;
    if (period.closed) {
      // A closed period can span several days; expand to one row per date.
      const end = period.endDate && compareDates(period.endDate, start) > 0 ? period.endDate : start;
      for (let date = start, i = 0; compareDates(date, end) <= 0 && i < 366; date = addDays(date, 1), i += 1) {
        rows.push({ date: formatIsoDate(date), closed: true });
      }
      continue;
    }
    const closeMinutes = fromTimeOfDay(period.closeTime);
    rows.push({
      date: formatIsoDate(start),
      open: formatClockTime(fromTimeOfDay(period.openTime)),
      close: formatClockTime(closeMinutes === 1440 ? 0 : closeMinutes),
    });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

// ── Comparison ───────────────────────────────────────────────────────────

function canonicalHours(rows = []) {
  const byDay = new Map();
  for (const row of rows ?? []) {
    const key = String(row?.day ?? '').trim().toLowerCase();
    if (!DAYS.includes(key)) continue;
    if (row.closed || !row.open || !row.close) {
      byDay.set(key, 'closed');
    } else {
      byDay.set(key, `${parseClockTime(row.open)}-${parseClockTime(row.close)}`);
    }
  }
  return DAYS.map(day => byDay.get(day) ?? 'closed');
}

// True when two of our 7-row hours arrays describe the same schedule
// (ignores row order, time formatting like "8:00 am" vs "8:00 AM", and `split`).
export function hoursEqual(a, b) {
  const left = canonicalHours(a);
  const right = canonicalHours(b);
  return left.every((value, index) => value === right[index]);
}
