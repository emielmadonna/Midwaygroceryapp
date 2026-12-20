// Editable public-site content that is not a business setting: photos, holiday
// hours, the announcement banner, the live cam, page copy and fuel offerings.
// Stored as ONE JSON document per store in `site_content`
// (supabase_site_content_migration.sql); photos live in the public
// `midway-site-media` bucket. If the migration has not been applied yet the
// store keeps working from memory and says so via `persistence`.

import crypto from 'node:crypto';

export const SITE_MEDIA_BUCKET = 'midway-site-media';
export const PHOTO_SLOTS = Object.freeze({
  hero: 'Homepage hero (big photo at the top)',
  rvHero: 'RV park page hero',
  tentHero: 'Tent camping page hero',
  og: 'Link preview image (shown when the site is shared)',
  find: 'Find us / location photo',
});
export const LIVE_CAM_PROVIDERS = Object.freeze(['youtube', 'hls', 'iframe', 'snapshot']);
export const FUEL_TYPES = Object.freeze(['unleaded', 'diesel', 'premium', 'non-ethanol', 'propane']);
const MAX_GALLERY = 24;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function defaultSiteContent() {
  return {
    media: {},
    gallery: [],
    announcement: { enabled: false, text: '', linkUrl: '', linkLabel: '', tone: 'info', startsAt: null, endsAt: null },
    specialHours: [],
    liveCam: { enabled: false, provider: 'youtube', url: '', title: 'Live from Midway', onlyDuringOpenHours: false, offlineMessage: 'The camera is offline right now.' },
    copy: { heroHeadline: '', heroLede: '' },
    fuel: { types: ['unleaded', 'diesel'], open24h: true, note: 'Pay at the pump, any hour' },
    updatedAt: null,
    updatedBy: null,
  };
}

export function createSiteContentStore({ supabase = null, tenantId = 'midway', locationId = 'plain', env = process.env, now = () => new Date(), cacheMs = 15000 } = {}) {
  let memory = defaultSiteContent();
  let persistence = supabase ? 'supabase' : 'memory';
  let unavailableAt = 0;
  let cache = null;
  // A missing table is re-checked every few minutes, so running the migration
  // takes effect without waiting for the server to restart.
  const RETRY_MS = 5 * 60 * 1000;
  const unavailable = () => {
    if (persistence !== 'unavailable') return false;
    if (now().getTime() - unavailableAt < RETRY_MS) return true;
    persistence = 'supabase';
    return false;
  };
  const bucket = env.SITE_MEDIA_BUCKET || SITE_MEDIA_BUCKET;

  async function load({ fresh = false } = {}) {
    if (!supabase || unavailable()) return normalizeSiteContent(memory);
    if (!fresh && cache && now().getTime() - cache.at < cacheMs) return cache.value;
    const { data, error } = await supabase
      .from('site_content')
      .select('content, updated_at, updated_by')
      .eq('tenant_id', tenantId)
      .eq('location_id', locationId)
      .maybeSingle();
    if (error) {
      if (isMissingTable(error)) {
        persistence = 'unavailable'; unavailableAt = now().getTime();
        console.warn('[SiteContent] site_content table is missing; run supabase_site_content_migration.sql. Using memory.');
        return normalizeSiteContent(memory);
      }
      throw error;
    }
    const value = normalizeSiteContent({ ...(data?.content || {}), updatedAt: data?.updated_at ?? null, updatedBy: data?.updated_by ?? null });
    cache = { at: now().getTime(), value };
    return value;
  }

  async function save(next, actor) {
    const value = normalizeSiteContent({ ...next, updatedAt: now().toISOString(), updatedBy: actor?.email || actor?.id || null });
    if (!supabase || unavailable()) {
      memory = value;
      return value;
    }
    const { updatedAt, updatedBy, ...content } = value;
    const { error } = await supabase.from('site_content').upsert({
      tenant_id: tenantId,
      location_id: locationId,
      content,
      updated_by: updatedBy,
      updated_at: updatedAt,
    }, { onConflict: 'tenant_id,location_id' });
    if (error) {
      if (isMissingTable(error)) {
        persistence = 'unavailable'; unavailableAt = now().getTime();
        memory = value;
        return value;
      }
      throw error;
    }
    cache = { at: now().getTime(), value };
    return value;
  }

  async function update(mutator, actor) {
    const current = await load({ fresh: true });
    const draft = structuredClone(current);
    const result = (await mutator(draft)) || draft;
    return save(result, actor);
  }

  async function uploadImage({ buffer, contentType, fileName = 'photo.jpg' }) {
    const type = String(contentType || '').toLowerCase();
    if (!IMAGE_TYPES.has(type)) throw siteContentError('SITE_PHOTO_TYPE', 'Site photos must be JPEG, PNG or WebP.');
    if (!buffer?.length) throw siteContentError('SITE_PHOTO_EMPTY', 'That photo is empty.');
    if (buffer.length > 15 * 1024 * 1024) throw siteContentError('SITE_PHOTO_TOO_LARGE', 'Site photos can be up to 15 MB.');
    if (!supabase) {
      // Local development: keep a data URL so the page still renders it.
      return { url: `data:${type};base64,${buffer.toString('base64')}`, path: null };
    }
    const path = `${now().toISOString().slice(0, 10)}/${crypto.randomUUID()}-${safeName(fileName, type)}`;
    const { error } = await supabase.storage.from(bucket).upload(path, buffer, { contentType: type, upsert: false, cacheControl: '31536000' });
    if (error) {
      if (/bucket not found/i.test(error.message || '')) {
        throw siteContentError('SITE_MEDIA_BUCKET_MISSING', `The "${bucket}" photo bucket does not exist yet. Run supabase_site_content_migration.sql.`, 409);
      }
      throw error;
    }
    return { url: publicUrl(path), path };
  }

  async function createImageUploadUrl({ fileName = 'photo.jpg', contentType = 'image/jpeg' } = {}) {
    const type = String(contentType).toLowerCase();
    if (!IMAGE_TYPES.has(type)) throw siteContentError('SITE_PHOTO_TYPE', 'Site photos must be JPEG, PNG or WebP.');
    if (!supabase) throw siteContentError('SITE_MEDIA_STORAGE_REQUIRED', 'Photo storage is not configured on this server.', 409);
    const path = `${now().toISOString().slice(0, 10)}/${crypto.randomUUID()}-${safeName(fileName, type)}`;
    const { data, error } = await supabase.storage.from(bucket).createSignedUploadUrl(path);
    if (error) throw error;
    return { path, signedUrl: data.signedUrl, token: data.token, publicUrl: publicUrl(path) };
  }

  function publicUrl(path) {
    const { data } = supabase.storage.from(bucket).getPublicUrl(path);
    return data.publicUrl;
  }

  return {
    get persistence() { return persistence; },
    load,
    update,
    uploadImage,
    createImageUploadUrl,
    publicUrlForPath: path => (supabase ? publicUrl(path) : null),
    async publicView({ timezone = 'America/Los_Angeles' } = {}) {
      return publicSiteContent(await load(), { now: now(), timezone });
    },
  };
}

// What the public bootstrap exposes: only live, in-window content.
export function publicSiteContent(content, { now = new Date(), timezone = 'America/Los_Angeles' } = {}) {
  const value = normalizeSiteContent(content);
  const today = dateInTimezone(now, timezone);
  const horizon = dateInTimezone(new Date(now.getTime() + 60 * 86400000), timezone);
  const announcement = value.announcement;
  const announcementLive = announcement.enabled && announcement.text
    && (!announcement.startsAt || announcement.startsAt <= now.toISOString())
    && (!announcement.endsAt || announcement.endsAt > now.toISOString());
  return {
    media: Object.fromEntries(Object.entries(value.media).map(([slot, item]) => [slot, { url: item.url, alt: item.alt }])),
    gallery: value.gallery.map(item => ({ url: item.url, alt: item.alt })),
    announcement: announcementLive
      ? { text: announcement.text, linkUrl: announcement.linkUrl, linkLabel: announcement.linkLabel, tone: announcement.tone }
      : null,
    specialHours: value.specialHours.filter(row => row.date >= today && row.date <= horizon),
    // Snapshot cams are served from our own domain (src/lib/live-cam-proxy.js).
    liveCam: value.liveCam.enabled && value.liveCam.url
      ? { provider: value.liveCam.provider, url: value.liveCam.provider === 'snapshot' ? '/api/public/live-cam.jpg' : value.liveCam.url, title: value.liveCam.title, onlyDuringOpenHours: value.liveCam.onlyDuringOpenHours, offlineMessage: value.liveCam.offlineMessage }
      : null,
    copy: value.copy,
    fuel: value.fuel,
  };
}

export function normalizeSiteContent(input = {}) {
  const base = defaultSiteContent();
  const media = {};
  for (const [slot, item] of Object.entries(input.media || {})) {
    if (!(slot in PHOTO_SLOTS)) continue;
    const normalized = normalizeMediaItem(item);
    if (normalized) media[slot] = normalized;
  }
  const gallery = (Array.isArray(input.gallery) ? input.gallery : []).map(normalizeMediaItem).filter(Boolean).slice(0, MAX_GALLERY);
  const announcement = { ...base.announcement, ...(input.announcement || {}) };
  announcement.enabled = announcement.enabled === true;
  announcement.text = String(announcement.text || '').trim().slice(0, 280);
  announcement.linkUrl = safeUrl(announcement.linkUrl) || '';
  announcement.linkLabel = String(announcement.linkLabel || '').trim().slice(0, 40);
  announcement.tone = ['info', 'alert', 'celebrate'].includes(announcement.tone) ? announcement.tone : 'info';
  announcement.startsAt = isoOrNull(announcement.startsAt);
  announcement.endsAt = isoOrNull(announcement.endsAt);
  const liveCam = { ...base.liveCam, ...(input.liveCam || {}) };
  liveCam.enabled = liveCam.enabled === true;
  liveCam.provider = LIVE_CAM_PROVIDERS.includes(liveCam.provider) ? liveCam.provider : 'youtube';
  liveCam.url = safeUrl(liveCam.url) || '';
  liveCam.title = String(liveCam.title || base.liveCam.title).trim().slice(0, 80);
  liveCam.onlyDuringOpenHours = liveCam.onlyDuringOpenHours === true;
  liveCam.offlineMessage = String(liveCam.offlineMessage || base.liveCam.offlineMessage).trim().slice(0, 160);
  const fuel = { ...base.fuel, ...(input.fuel || {}) };
  fuel.types = [...new Set((Array.isArray(fuel.types) ? fuel.types : []).map(type => String(type).toLowerCase()).filter(type => FUEL_TYPES.includes(type)))];
  fuel.open24h = fuel.open24h !== false;
  fuel.note = String(fuel.note || '').trim().slice(0, 80);
  return {
    media,
    gallery,
    announcement,
    specialHours: normalizeSpecialHours(input.specialHours),
    liveCam,
    copy: {
      heroHeadline: String(input.copy?.heroHeadline || '').trim().slice(0, 90),
      heroLede: String(input.copy?.heroLede || '').trim().slice(0, 280),
    },
    fuel,
    updatedAt: input.updatedAt ?? null,
    updatedBy: input.updatedBy ?? null,
  };
}

export function normalizeSpecialHours(rows) {
  const byDate = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const date = String(row?.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const note = String(row?.note || '').trim().slice(0, 80);
    if (row.closed === true || (!row.open && !row.close)) byDate.set(date, { date, closed: true, ...(note ? { note } : {}) });
    else byDate.set(date, { date, open: String(row.open).trim(), close: String(row.close).trim(), ...(note ? { note } : {}) });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// YouTube watch/share/live links become an embeddable URL.
export function liveCamEmbedUrl(provider, url) {
  if (provider !== 'youtube') return url;
  try {
    const parsed = new URL(url);
    let id = '';
    if (parsed.hostname === 'youtu.be') id = parsed.pathname.slice(1);
    else if (parsed.pathname.startsWith('/embed/')) return url;
    else if (parsed.pathname.startsWith('/live/')) id = parsed.pathname.split('/')[2];
    else id = parsed.searchParams.get('v') || '';
    if (!id && parsed.searchParams.get('channel')) return url;
    return id ? `https://www.youtube.com/embed/${id}?autoplay=1&mute=1&playsinline=1` : url;
  } catch {
    return url;
  }
}

function normalizeMediaItem(item) {
  const url = safeUrl(item?.url, { allowData: true });
  if (!url) return null;
  return {
    url,
    alt: String(item.alt || '').trim().slice(0, 200),
    ...(item.path ? { path: String(item.path) } : {}),
    ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
  };
}

function safeUrl(value, { allowData = false } = {}) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('/')) return text;
  if (allowData && /^data:image\/(jpeg|png|webp);base64,/.test(text)) return text;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function isoOrNull(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function dateInTimezone(date, timezone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function isMissingTable(error) {
  const text = `${error?.code || ''} ${error?.message || ''}`;
  return /42P01|PGRST205|does not exist|could not find the table/i.test(text);
}

function safeName(fileName, type) {
  const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type] || 'jpg';
  const base = String(fileName).replace(/\.[a-z0-9]+$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'photo';
  return `${base}.${extension}`;
}

function siteContentError(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
