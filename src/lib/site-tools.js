// Website tools for Ask Midway: the owner runs midwayplain.com by chatting.
// Everything here edits what the PUBLIC site shows, so every write is
// approval-gated (sideEffect: 'destructive') and audited.

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const TIME_PATTERN = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/i;

export function createSiteService({ store, providerConnections = null, now = () => new Date() } = {}) {
  if (!store) throw new Error('Site service requires a store.');

  async function readSettings() {
    return store.getAdminSettings({ featureFlags: store.flags?.() ?? {}, refresh: true });
  }

  return {
    async getOverview() {
      const [bootstrap, settings, providers] = await Promise.all([
        store.publicBootstrap(),
        readSettings(),
        providerConnections?.listStatuses?.().catch(() => []) ?? [],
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
        warnings,
      };
    },

    async listHours() {
      const settings = await readSettings().catch(() => ({}));
      return {
        timezone: settings.business?.timezone || 'America/Los_Angeles',
        hours: await store.listStoreHours(),
      };
    },

    async updateHours({ days = [] } = {}) {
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
      return { hours: saved, changed: days.map(change => normalizeDay(change.day)) };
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
    handler: async ({ input }) => siteService.updateHours(input),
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
