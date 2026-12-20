// Website tools for Ask Midway: the owner runs midwayplain.com by chatting.
// Everything here edits what the PUBLIC site shows, so every write is
// approval-gated (sideEffect: 'destructive') and audited.

import { PHOTO_SLOTS, LIVE_CAM_PROVIDERS, FUEL_TYPES, normalizeSpecialHours, createSiteContentStore, dateInTimezone } from './site-content.js';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const TIME_PATTERN = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/i;

export function createSiteService({
  store,
  providerConnections = null,
  siteContent = createSiteContentStore(),
  commandCenter = null,
  onHoursChanged = null,
  onFuelChanged = null,
  now = () => new Date(),
} = {}) {
  if (!store) throw new Error('Site service requires a store.');

  async function notifyHoursChanged(actor) {
    if (!onHoursChanged) return null;
    try {
      return await onHoursChanged({ actor });
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async function resolveImage({ uploadId, imageUrl }) {
    if (uploadId) {
      if (!commandCenter?.readUploadContent) throw siteError('SITE_PHOTO_UPLOAD_UNAVAILABLE', 'Uploaded files cannot be read on this server.', 409);
      const stored = await commandCenter.readUploadContent(uploadId);
      const match = String(stored?.dataUrl || '').match(/^data:([^;,]+);base64,(.+)$/);
      if (!match || !match[1].startsWith('image/')) throw siteError('SITE_PHOTO_NOT_IMAGE', 'That upload is not a photo.');
      return siteContent.uploadImage({ buffer: Buffer.from(match[2], 'base64'), contentType: match[1], fileName: stored.fileName || 'photo.jpg' });
    }
    const url = String(imageUrl || '').trim();
    if (/^https:\/\//.test(url) || url.startsWith('/images/')) return { url };
    throw siteError('SITE_PHOTO_REQUIRED', 'Send the photo in the chat (or give an https link) so I can put it on the site.');
  }

  async function readSettings() {
    return store.getAdminSettings({ featureFlags: store.flags?.() ?? {}, refresh: true });
  }

  return {
    async getOverview() {
      const [bootstrap, settings, providers, content] = await Promise.all([
        store.publicBootstrap(),
        readSettings(),
        providerConnections?.listStatuses?.().catch(() => []) ?? [],
        siteContent.load().catch(() => null),
      ]);
      const flags = bootstrap.featureFlags || {};
      const timezone = settings.business?.timezone || 'America/Los_Angeles';
      const today = dayInTimezone(now(), timezone);
      const instagram = providers.find?.(provider => provider.providerKey === 'instagram');
      const warnings = [];
      if (!flags.instagram) {
        warnings.push(instagram?.status === 'connected'
          ? 'Instagram is connected but no posts came back, so the Instagram section is hidden.'
          : 'Instagram is not connected, so the Instagram section is hidden on the site.');
      }
      if (!bootstrap.fuelPrices?.length) warnings.push('No fuel prices are set, so the fuel price is hidden.');
      if (!flags.products) warnings.push('Order Ahead products are hidden (turned off or no products).');
      return {
        url: settings.publicSite?.url || 'https://www.midwayplain.com',
        business: settings.business,
        today: { day: today, hours: (bootstrap.hours || []).find(row => row.day === today) || null },
        hours: bootstrap.hours,
        visibleSections: Object.entries(flags).filter(([, on]) => on === true).map(([key]) => key),
        sections: (bootstrap.sections || []).map(({ key, enabled, title }) => ({ key, enabled, title })),
        fuelPrices: bootstrap.fuelPrices,
        counts: {
          products: bootstrap.products?.length ?? 0,
          rvSites: bootstrap.rvSites?.length ?? 0,
          instagramPosts: bootstrap.settings?.instagramFeed?.length ?? 0,
        },
        instagram: instagram ? { status: instagram.status, lastSyncAt: instagram.lastSyncAt ?? null, error: instagram.errorMessage ?? null } : { status: 'not_connected' },
        photos: content ? Object.fromEntries(Object.keys(PHOTO_SLOTS).map(slot => [slot, content.media[slot]?.url || 'built-in default'])) : null,
        galleryPhotos: content?.gallery.length ?? 0,
        announcement: content?.announcement.enabled ? content.announcement : null,
        upcomingSpecialHours: content?.specialHours.filter(row => row.date >= dateInTimezone(now(), timezone)) ?? [],
        liveCam: content ? { enabled: content.liveCam.enabled, provider: content.liveCam.provider, url: content.liveCam.url || null } : null,
        fuel: content?.fuel ?? null,
        contentStorage: siteContent.persistence,
        warnings: siteContent.persistence === 'unavailable'
          ? [...warnings, 'Website content storage is not set up yet (the site_content migration has not been run), so photo/banner/holiday changes will not survive a restart.']
          : warnings,
      };
    },

    async listHours() {
      const settings = await readSettings().catch(() => ({}));
      return {
        timezone: settings.business?.timezone || 'America/Los_Angeles',
        hours: await store.listStoreHours(),
      };
    },

    async updateHours({ days = [], actor } = {}) {
      if (!Array.isArray(days) || !days.length) throw siteError('SITE_HOURS_REQUIRED', 'Say which days to change.');
      const current = await store.listStoreHours();
      const byDay = new Map(current.map(row => [row.day, { ...row }]));
      for (const change of days) {
        const day = normalizeDay(change?.day);
        if (!day) throw siteError('SITE_HOURS_DAY_INVALID', `"${change?.day}" is not a day of the week.`);
        if (change.closed === true) {
          byDay.set(day, { day, closed: true });
          continue;
        }
        const open = formatTime(change.open);
        const close = formatTime(change.close);
        if (!open || !close) {
          throw siteError('SITE_HOURS_TIME_INVALID', `Give both an opening and closing time for ${day}, like "8:00 AM" and "7:00 PM", or mark it closed.`);
        }
        if (minutesOf(close) <= minutesOf(open)) {
          throw siteError('SITE_HOURS_TIME_ORDER', `${capitalize(day)} closes (${close}) before it opens (${open}).`);
        }
        byDay.set(day, { day, open, close });
      }
      // Always save the full week so a partial change never resets other days.
      const saved = await store.updateStoreHours(DAYS.map(day => byDay.get(day) || { day, closed: true }));
      const google = await notifyHoursChanged(actor);
      return { hours: saved, changed: days.map(change => normalizeDay(change.day)), ...(google ? { google } : {}) };
    },

    async listSpecialHours() {
      const content = await siteContent.load();
      return { specialHours: content.specialHours };
    },

    async setSpecialHours({ entries = [], actor } = {}) {
      if (!Array.isArray(entries) || !entries.length) throw siteError('SITE_SPECIAL_HOURS_REQUIRED', 'Give at least one date.');
      const cleaned = entries.map(entry => {
        if (entry.remove === true) return { date: entry.date, remove: true };
        if (entry.closed === true) return { date: entry.date, closed: true, note: entry.note };
        const open = formatTime(entry.open);
        const close = formatTime(entry.close);
        if (!open || !close) throw siteError('SITE_HOURS_TIME_INVALID', `Give an opening and closing time for ${entry.date}, or mark it closed.`);
        if (minutesOf(close) <= minutesOf(open)) throw siteError('SITE_HOURS_TIME_ORDER', `${entry.date} closes before it opens.`);
        return { date: entry.date, open, close, note: entry.note };
      });
      for (const entry of cleaned) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(entry.date || ''))) throw siteError('SITE_DATE_INVALID', `"${entry.date}" is not a date like 2026-12-24.`);
      }
      const content = await siteContent.update(draft => {
        const byDate = new Map(draft.specialHours.map(row => [row.date, row]));
        for (const entry of cleaned) {
          if (entry.remove) byDate.delete(entry.date);
          else byDate.set(entry.date, entry);
        }
        draft.specialHours = normalizeSpecialHours([...byDate.values()]);
        return draft;
      }, actor);
      const google = await notifyHoursChanged(actor);
      return { specialHours: content.specialHours, ...(google ? { google } : {}) };
    },

    async listPhotos() {
      const content = await siteContent.load();
      return {
        slots: Object.entries(PHOTO_SLOTS).map(([slot, label]) => ({ slot, label, current: content.media[slot] || null, usingDefault: !content.media[slot] })),
        gallery: content.gallery,
        storage: siteContent.persistence,
      };
    },

    async setPhoto({ slot, uploadId, imageUrl, alt = '', actor, prepared = null } = {}) {
      const target = slot === 'gallery' ? 'gallery' : slot;
      if (target !== 'gallery' && !(target in PHOTO_SLOTS)) throw siteError('SITE_PHOTO_SLOT', `Unknown photo spot "${slot}".`);
      const image = prepared?.url ? prepared : await resolveImage({ uploadId, imageUrl });
      const item = { url: image.url, alt: String(alt || '').trim(), ...(image.path ? { path: image.path } : {}), updatedAt: now().toISOString() };
      const content = await siteContent.update(draft => {
        if (target === 'gallery') draft.gallery = [item, ...draft.gallery];
        else draft.media[target] = item;
        return draft;
      }, actor);
      return { slot: target, photo: item, gallery: target === 'gallery' ? content.gallery.length : undefined };
    },

    async removePhoto({ slot, url, actor } = {}) {
      const content = await siteContent.update(draft => {
        if (slot === 'gallery') draft.gallery = draft.gallery.filter(item => item.url !== url);
        else delete draft.media[slot];
        return draft;
      }, actor);
      return { slot, restoredDefault: slot !== 'gallery', gallery: content.gallery.length };
    },

    async setAnnouncement({ enabled = true, text, linkUrl, linkLabel, tone, startsAt, endsAt, actor } = {}) {
      const content = await siteContent.update(draft => {
        draft.announcement = {
          ...draft.announcement,
          enabled: enabled !== false,
          ...(text === undefined ? {} : { text }),
          ...(linkUrl === undefined ? {} : { linkUrl }),
          ...(linkLabel === undefined ? {} : { linkLabel }),
          ...(tone === undefined ? {} : { tone }),
          ...(startsAt === undefined ? {} : { startsAt }),
          ...(endsAt === undefined ? {} : { endsAt }),
        };
        return draft;
      }, actor);
      if (content.announcement.enabled && !content.announcement.text) throw siteError('SITE_ANNOUNCEMENT_TEXT', 'The banner needs some text.');
      return { announcement: content.announcement };
    },

    async updateCopy({ heroHeadline, heroLede, actor } = {}) {
      const content = await siteContent.update(draft => {
        if (heroHeadline !== undefined) draft.copy.heroHeadline = heroHeadline;
        if (heroLede !== undefined) draft.copy.heroLede = heroLede;
        return draft;
      }, actor);
      return { copy: content.copy, note: 'Empty text means the built-in wording is shown.' };
    },

    async setFuelOfferings({ types, open24h, note, actor } = {}) {
      const content = await siteContent.update(draft => {
        if (types !== undefined) draft.fuel.types = types;
        if (open24h !== undefined) draft.fuel.open24h = open24h;
        if (note !== undefined) draft.fuel.note = note;
        return draft;
      }, actor);
      let google = null;
      if (onFuelChanged) {
        try { google = await onFuelChanged({ fuel: content.fuel, actor }); } catch (error) { google = { ok: false, error: error.message }; }
      }
      return { fuel: content.fuel, ...(google ? { google } : {}) };
    },

    async getLiveCam() {
      const content = await siteContent.load();
      return { liveCam: content.liveCam, providers: LIVE_CAM_PROVIDERS };
    },

    async setLiveCam({ actor, ...changes } = {}) {
      const content = await siteContent.update(draft => {
        draft.liveCam = { ...draft.liveCam, ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) };
        return draft;
      }, actor);
      if (content.liveCam.enabled && !content.liveCam.url) {
        throw siteError('SITE_LIVE_CAM_URL', 'The live cam needs a stream or embed link before it can be turned on.');
      }
      return { liveCam: content.liveCam };
    },

    async updateSection({ key, enabled, title, copy, items } = {}) {
      const sectionKey = String(key || '').trim();
      if (!sectionKey) throw siteError('SITE_SECTION_REQUIRED', 'Say which section to change.');
      const settings = await readSettings();
      const sections = [...(settings.publicSite?.sections || [])];
      const index = sections.findIndex(section => section.key === sectionKey);
      const existing = index >= 0 ? sections[index] : { key: sectionKey, enabled: true, title: '', copy: '', items: [] };
      const next = {
        ...existing,
        ...(enabled === undefined ? {} : { enabled: enabled !== false }),
        ...(title === undefined ? {} : { title: String(title) }),
        ...(copy === undefined ? {} : { copy: String(copy) }),
        ...(items === undefined ? {} : { items: Array.isArray(items) ? items : [] }),
      };
      if (index >= 0) sections[index] = next;
      else sections.push(next);
      // update_settings replaces the WHOLE array; this patches one section.
      const updated = await store.updateAdminSettings({ publicSite: { sections } });
      return { section: (updated.publicSite?.sections || []).find(section => section.key === sectionKey) || next };
    },

    async instagramStatus() {
      const providers = await providerConnections?.listStatuses?.().catch(() => []) ?? [];
      const instagram = providers.find?.(provider => provider.providerKey === 'instagram');
      const bootstrap = await store.publicBootstrap().catch(() => null);
      const settings = await readSettings().catch(() => ({}));
      return {
        status: instagram?.status || 'not_connected',
        handle: settings.business?.instagramHandle || null,
        lastSyncAt: instagram?.lastSyncAt ?? null,
        error: instagram?.errorMessage ?? null,
        postsOnSite: bootstrap?.settings?.instagramFeed?.length ?? 0,
        sectionVisible: Boolean(bootstrap?.featureFlags?.instagram),
        howToConnect: instagram?.status === 'connected'
          ? null
          : 'The owner connects Instagram from Connections in the admin (needs the Meta app set up first).',
      };
    },

    async refreshInstagram({ actor } = {}) {
      if (!store.refreshInstagramConnection) throw siteError('SITE_INSTAGRAM_UNAVAILABLE', 'Instagram refresh is not available.', 409);
      await store.refreshInstagramConnection({ actor });
      return this.instagramStatus();
    },
  };
}

export function registerSiteTools(registry, { siteService } = {}) {
  if (!registry) throw new Error('Registry is required.');
  if (!siteService) throw new Error('Site service is required.');

  registry.register({
    name: 'get_site_overview',
    description: 'See what midwayplain.com is showing right now: business info, today\'s hours, the weekly hours, which sections are visible, fuel prices, Instagram status, and warnings about anything hidden or broken. Use this first for any question about the website.',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => siteService.getOverview(),
  });

  registry.register({
    name: 'list_store_hours',
    description: 'Read the store\'s weekly opening hours exactly as the public website shows them.',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => siteService.listHours(),
  });

  registry.register({
    name: 'update_store_hours',
    description: 'Change the weekly store hours shown on the website. Only list the days that change; other days stay as they are. Times like "8:00 AM" / "7:00 PM". Use closed:true for a closed day. Requires owner approval.',
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'store_hours', id: 'midway' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['days'],
      properties: {
        days: {
          type: 'array',
          minItems: 1,
          maxItems: 7,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['day'],
            properties: {
              day: { type: 'string', enum: DAYS },
              open: { type: 'string', description: 'Opening time, e.g. "8:00 AM".' },
              close: { type: 'string', description: 'Closing time, e.g. "7:00 PM".' },
              closed: { type: 'boolean', description: 'True if the store is closed all day.' },
            },
          },
        },
      },
    },
    handler: async ({ input, actor }) => siteService.updateHours({ ...input, actor }),
  });

  registry.register({
    name: 'update_site_section',
    description: 'Change ONE website section by key (e.g. "instagram", "events", "coffee", "products") without touching the others: show or hide it, or change its title, text, or items. Requires owner approval.',
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_settings', id: 'sections' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['key'],
      properties: {
        key: { type: 'string', description: 'Section key, e.g. "events".' },
        enabled: { type: 'boolean', description: 'Show (true) or hide (false) the section.' },
        title: { type: 'string' },
        copy: { type: 'string', description: 'Body text for the section.' },
        items: { type: 'array', items: { type: 'object' }, description: 'Replaces the section\'s items (events, menu entries).' },
      },
    },
    handler: async ({ input }) => siteService.updateSection(input),
  });

  registry.register({
    name: 'list_special_hours',
    description: 'List holiday / special-day hours (one-off dates that override the weekly hours, e.g. Christmas Eve).',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => siteService.listSpecialHours(),
  });

  registry.register({
    name: 'set_special_hours',
    description: 'Add, change or remove holiday / special-day hours for specific dates (YYYY-MM-DD in the store time zone). Shown on the website and synced to Google. Requires owner approval.',
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_content', id: 'special_hours' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['entries'],
      properties: {
        entries: {
          type: 'array',
          minItems: 1,
          maxItems: 60,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['date'],
            properties: {
              date: { type: 'string', description: 'YYYY-MM-DD' },
              open: { type: 'string' },
              close: { type: 'string' },
              closed: { type: 'boolean' },
              note: { type: 'string', description: 'Short label, e.g. "Christmas Eve".' },
              remove: { type: 'boolean', description: 'True to delete this date\'s special hours.' },
            },
          },
        },
      },
    },
    handler: async ({ input, actor }) => siteService.setSpecialHours({ ...input, actor }),
  });

  registry.register({
    name: 'list_site_photos',
    description: 'List the website photo spots (homepage hero, RV page, tent page, link preview, location) and the photo gallery, with what is showing now.',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => siteService.listPhotos(),
  });

  registry.register({
    name: 'set_site_photo',
    description: `Put a photo on the website. slot is one of: ${Object.keys(PHOTO_SLOTS).join(', ')}, or "gallery" to add it to the photo gallery. Use the uploadId of a photo the owner sent in this chat (it is given next to the image), or an https image link. Always write short alt text describing the photo. Requires owner approval.`,
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_content', id: 'media' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['slot'],
      properties: {
        slot: { type: 'string', enum: [...Object.keys(PHOTO_SLOTS), 'gallery'] },
        uploadId: { type: 'string', description: 'uploadId of a photo sent in the chat.' },
        imageUrl: { type: 'string', description: 'https link to an image, if not uploaded in chat.' },
        alt: { type: 'string', description: 'What the photo shows, for screen readers and Google.' },
      },
    },
    handler: async ({ input, actor }) => siteService.setPhoto({ ...input, actor }),
  });

  registry.register({
    name: 'remove_site_photo',
    description: 'Remove a custom website photo: for a slot this restores the built-in photo; for "gallery" pass the photo url to remove it from the gallery. Requires owner approval.',
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_content', id: 'media' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['slot'],
      properties: {
        slot: { type: 'string', enum: [...Object.keys(PHOTO_SLOTS), 'gallery'] },
        url: { type: 'string' },
      },
    },
    handler: async ({ input, actor }) => siteService.removePhoto({ ...input, actor }),
  });

  registry.register({
    name: 'set_site_announcement',
    description: 'Show, change or hide the announcement banner at the top of the website (e.g. "Closing at 3pm today for the storm"). Optional start/end times (ISO) make it appear and disappear automatically. Requires owner approval.',
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_content', id: 'announcement' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean', description: 'false hides the banner.' },
        text: { type: 'string' },
        linkUrl: { type: 'string' },
        linkLabel: { type: 'string' },
        tone: { type: 'string', enum: ['info', 'alert', 'celebrate'] },
        startsAt: { type: 'string', description: 'ISO date-time to start showing.' },
        endsAt: { type: 'string', description: 'ISO date-time to stop showing.' },
      },
    },
    handler: async ({ input, actor }) => siteService.setAnnouncement({ ...input, actor }),
  });

  registry.register({
    name: 'update_site_text',
    description: 'Change the big headline and the intro sentence at the top of the homepage. Send an empty string to go back to the built-in wording. Requires owner approval.',
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_content', id: 'copy' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        heroHeadline: { type: 'string', description: 'Up to 90 characters.' },
        heroLede: { type: 'string', description: 'Up to 280 characters.' },
      },
    },
    handler: async ({ input, actor }) => siteService.updateCopy({ ...input, actor }),
  });

  registry.register({
    name: 'set_fuel_offerings',
    description: `Set which fuels Midway sells (${FUEL_TYPES.join(', ')}) and whether the pumps are 24/7. Shown on the website and pushed to Google. For prices use update_fuel_price. Requires owner approval.`,
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_content', id: 'fuel' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        types: { type: 'array', items: { type: 'string', enum: [...FUEL_TYPES] } },
        open24h: { type: 'boolean' },
        note: { type: 'string', description: 'Short line, e.g. "Pay at the pump, any hour".' },
      },
    },
    handler: async ({ input, actor }) => siteService.setFuelOfferings({ ...input, actor }),
  });

  registry.register({
    name: 'get_live_cam',
    description: 'See the website live cam settings: on/off, stream type, link.',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => siteService.getLiveCam(),
  });

  registry.register({
    name: 'set_live_cam',
    description: 'Turn the website live cam on or off, or change its stream. provider: youtube (a YouTube live/watch link), hls (an .m3u8 stream URL), iframe (a camera vendor\'s embed/share page), snapshot (a still image URL that refreshes every 30s). Requires owner approval.',
    requiredScope: 'owner',
    sideEffect: 'destructive',
    auditTarget: { type: 'site_content', id: 'live_cam' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' },
        provider: { type: 'string', enum: [...LIVE_CAM_PROVIDERS] },
        url: { type: 'string' },
        title: { type: 'string' },
        onlyDuringOpenHours: { type: 'boolean' },
        offlineMessage: { type: 'string' },
      },
    },
    handler: async ({ input, actor }) => siteService.setLiveCam({ ...input, actor }),
  });

  registry.register({
    name: 'instagram_status',
    description: 'Check whether Instagram is connected, when it last refreshed, and how many posts show on the website.',
    requiredScope: 'read',
    sideEffect: 'read',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async () => siteService.instagramStatus(),
  });

  registry.register({
    name: 'refresh_instagram',
    description: 'Refresh the Instagram connection token so the website feed keeps working. Safe to run any time.',
    requiredScope: 'owner',
    sideEffect: 'mutation',
    auditTarget: { type: 'provider_connection', id: 'instagram' },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    handler: async ({ actor }) => siteService.refreshInstagram({ actor }),
  });
}

export function formatTime(value) {
  const match = String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ').match(TIME_PATTERN);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  const meridiem = match[3]?.replaceAll('.', '');
  if (minutes > 59) return null;
  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
  } else {
    // 24-hour input like "19:00".
    if (hours > 23) return null;
    if (!match[2]) return null;
  }
  let suffix = meridiem ? meridiem.toUpperCase() : (hours >= 12 ? 'PM' : 'AM');
  if (!meridiem) hours = hours % 12 || 12;
  return `${hours}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

function minutesOf(display) {
  const [time, suffix] = display.split(' ');
  const [hours, minutes] = time.split(':').map(Number);
  return ((hours % 12) + (suffix === 'PM' ? 12 : 0)) * 60 + minutes;
}

function normalizeDay(value) {
  const day = String(value || '').trim().toLowerCase();
  return DAYS.find(candidate => candidate === day || candidate.slice(0, 3) === day) || null;
}

function dayInTimezone(date, timezone) {
  try {
    return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: timezone }).format(date).toLowerCase();
  } catch {
    return DAYS[date.getDay()];
  }
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function siteError(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
