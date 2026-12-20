import test from 'node:test';
import assert from 'node:assert/strict';

import { createMidwayHarness } from '../src/lib/midway-harness.js';
import { createTenantConfig } from '../src/lib/tenant-config.js';
import { createToolRegistry } from '../src/lib/tool-registry.js';
import { createAgent } from '../src/lib/agent.js';
import { createSiteService, registerSiteTools, formatTime } from '../src/lib/site-tools.js';

const env = { NODE_ENV: 'test', MIDWAY_ALLOW_MEMORY_STORE: 'true' };
const owner = { id: 'owner', email: 'owner@midway.local', role: 'owner' };

function setup() {
  const store = createMidwayHarness({
    env,
    tenantConfig: createTenantConfig({
      tenantId: 'midway',
      locationId: 'plain',
      business: {
        name: 'Midway Gas & Grocery',
        publicBrandName: 'Midway Gas & Grocery',
        phone: '(509) 596-1076',
        address: '14193 Chiwawa Loop RD, Leavenworth, WA 98826',
        timezone: 'America/Los_Angeles',
        instagramHandle: 'midwayplain',
      },
      publicSite: {
        theme: 'midway_farmhouse',
        sections: [
          { key: 'events', enabled: true, title: 'Events', copy: 'Old copy', items: [] },
          { key: 'coffee', enabled: true, title: 'Coffee', copy: '', items: [] },
        ],
      },
    }),
  });
  const siteService = createSiteService({ store, now: () => new Date('2026-12-24T18:00:00Z') });
  const registry = createToolRegistry();
  registerSiteTools(registry, { siteService });
  return { store, siteService, registry };
}

test('formatTime accepts the ways an owner types a time', () => {
  assert.equal(formatTime('8am'), '8:00 AM');
  assert.equal(formatTime('7:30 pm'), '7:30 PM');
  assert.equal(formatTime('19:00'), '7:00 PM');
  assert.equal(formatTime('3 p.m.'), '3:00 PM');
  assert.equal(formatTime('25:00'), null);
  assert.equal(formatTime('noonish'), null);
});

test('update_store_hours changes only the named days', async () => {
  const { store, registry } = setup();
  const before = await store.listStoreHours();
  const result = await registry.execute('update_store_hours', {
    input: { days: [{ day: 'tuesday', open: '9am', close: '3pm' }, { day: 'sunday', closed: true }] },
    actor: owner,
    store,
  });
  const byDay = Object.fromEntries(result.hours.map(row => [row.day, row]));
  assert.deepEqual(byDay.tuesday, { day: 'tuesday', open: '9:00 AM', close: '3:00 PM' });
  assert.deepEqual(byDay.sunday, { day: 'sunday', closed: true });
  assert.deepEqual(byDay.friday, before.find(row => row.day === 'friday'));
  assert.equal((await store.listStoreHours()).length, 7);
});

test('update_store_hours rejects closing before opening', async () => {
  const { store, registry } = setup();
  await assert.rejects(
    registry.execute('update_store_hours', { input: { days: [{ day: 'monday', open: '5pm', close: '8am' }] }, actor: owner, store }),
    error => error.code === 'SITE_HOURS_TIME_ORDER',
  );
});

test('update_site_section patches one section and leaves the others', async () => {
  const { store, registry } = setup();
  await registry.execute('update_site_section', {
    input: { key: 'events', copy: 'Live music Saturday', enabled: false },
    actor: owner,
    store,
  });
  const settings = await store.getAdminSettings({ refresh: true });
  const events = settings.publicSite.sections.find(section => section.key === 'events');
  assert.equal(events.copy, 'Live music Saturday');
  assert.equal(events.enabled, false);
  assert.ok(settings.publicSite.sections.find(section => section.key === 'coffee'), 'coffee section must survive');
});

test('get_site_overview reports today in the store time zone and explains hidden sections', async () => {
  const { store, registry } = setup();
  const overview = await registry.execute('get_site_overview', { input: {}, actor: owner, store });
  assert.equal(overview.today.day, 'thursday');
  assert.equal(overview.hours.length, 7);
  assert.ok(overview.warnings.some(warning => /Instagram/.test(warning)));
});

test('website writes need owner approval before they run', async () => {
  const { store, registry } = setup();
  let calls = 0;
  const provider = {
    async runTurn() {
      calls += 1;
      if (calls === 1) {
        const toolCalls = [{ id: 'call_hours', name: 'update_store_hours', arguments: { days: [{ day: 'wednesday', open: '8:00 AM', close: '5:00 PM' }] } }];
        return { message: { role: 'assistant', content: '', toolCalls }, toolCalls };
      }
      return { message: { role: 'assistant', content: 'Done.', toolCalls: [] }, toolCalls: [] };
    },
  };
  const agent = createAgent({ provider, registry, store });
  const first = await agent.runTurn({ messages: [{ role: 'user', content: 'Open Wednesdays 8-5' }], actor: owner });
  assert.equal(first.finishReason, 'awaiting_confirmation');
  assert.equal((await store.listStoreHours()).find(row => row.day === 'wednesday').closed, true);

  const second = await agent.runTurn({
    messages: [{ role: 'user', content: 'Open Wednesdays 8-5' }],
    actor: owner,
    pendingConfirmation: first.pendingConfirmation,
    confirmations: { call_hours: true },
  });
  assert.equal(second.message.content, 'Done.');
  assert.equal((await store.listStoreHours()).find(row => row.day === 'wednesday').open, '8:00 AM');
});
