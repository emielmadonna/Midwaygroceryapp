// Pre-render the homepage after `vite build` so crawlers that don't run
// JavaScript (GPTBot, ClaudeBot, PerplexityBot) get the real page text.
// The browser still mounts the app on top of this HTML as before.
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = process.cwd();
const memory = new Map();
const noop = () => {};
globalThis.__MIDWAY_PRERENDER__ = true;
globalThis.window = {
  location: { port: '', hostname: 'www.midwayplain.com', pathname: '/', search: '', hash: '', href: 'https://www.midwayplain.com/' },
  addEventListener: noop, removeEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  innerWidth: 1280, innerHeight: 900, scrollY: 0, setTimeout, clearTimeout, setInterval, clearInterval,
};
globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
globalThis.window.localStorage = globalThis.localStorage;

// Live site data (hours, fuel, copy), so the HTML carries today's real hours,
// not the fallback list. If the API can't be reached, build with the fallback.
const BOOTSTRAP_URL = process.env.MIDWAY_PRERENDER_BOOTSTRAP_URL || 'https://www.midwayplain.com/api/public/bootstrap';
let bootstrap = null;
try {
  const res = await fetch(BOOTSTRAP_URL, { signal: AbortSignal.timeout(10000) });
  const body = await res.json();
  if (res.ok && body.ok && body.data) bootstrap = body.data;
} catch (err) {
  console.warn(`prerender: live data unavailable (${err.message}); using fallback hours`);
}

const { render } = await import(pathToFileURL(resolve(root, '.prerender/prerender-entry.js')).href);
const builtAt = Date.now();
const html = render(bootstrap, builtAt);
const file = resolve(root, 'dist/index.html');
let page = readFileSync(file, 'utf8');
if (!page.includes('<div id="root"></div>')) throw new Error('dist/index.html has no empty #root to fill');
// The data and clock the HTML was built with, so the browser can take it over exactly.
// Without live data the page ships with an empty #root and mounts the normal way.
const data = bootstrap
  ? `\n<script id="midway-bootstrap" type="application/json">${JSON.stringify({ builtAt, data: bootstrap }).replace(/</g, '\\u003c')}</script>`
  : '';
if (!bootstrap) console.warn('prerender: no live data, homepage left for the browser to build');
if (bootstrap) page = page.replace('<div id="root"></div>', `<div id="root">${html}</div>${data}`);

// Opening hours in the business JSON-LD, from the same live hours.
const DAYS = { sunday: 'Sunday', monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday', thursday: 'Thursday', friday: 'Friday', saturday: 'Saturday' };
const to24 = (t) => {
  const m = String(t || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === 'PM') h += 12;
  return `${String(h).padStart(2, '0')}:${m[2] || '00'}`;
};
const hours = Array.isArray(bootstrap?.hours) ? bootstrap.hours : null;
if (hours) {
  const spec = hours
    .filter((d) => DAYS[d.day] && !d.closed && to24(d.open) && to24(d.close))
    .map((d) => ({ '@type': 'OpeningHoursSpecification', dayOfWeek: `https://schema.org/${DAYS[d.day]}`, opens: to24(d.open), closes: to24(d.close) }));
  const pumps = {
    '@type': 'GasStation',
    name: 'Midway fuel pumps (pay at the pump)',
    description: 'Unleaded, non-ethanol 91 and diesel, 24/7.',
    openingHoursSpecification: { '@type': 'OpeningHoursSpecification', dayOfWeek: Object.values(DAYS).map((d) => `https://schema.org/${d}`), opens: '00:00', closes: '23:59' },
  };
  const marker = '"@id": "https://www.midwayplain.com/#business",';
  if (spec.length && page.includes(marker)) {
    page = page.replace(marker, `${marker}\n  "openingHoursSpecification": ${JSON.stringify(spec)},\n  "department": ${JSON.stringify(pumps)},`);
  }
}
writeFileSync(file, page);

// The homepage changes on every deploy (live hours), so date it in the sitemap.
const sitemap = resolve(root, 'dist/sitemap.xml');
try {
  const today = new Date().toISOString().slice(0, 10);
  const xml = readFileSync(sitemap, 'utf8').replace(
    /(<loc>https:\/\/www\.midwayplain\.com\/<\/loc>\s*<lastmod>)[^<]*(<\/lastmod>)/,
    `$1${today}$2`,
  );
  writeFileSync(sitemap, xml);
} catch (err) {
  console.warn(`prerender: sitemap not updated (${err.message})`);
}
rmSync(resolve(root, '.prerender'), { recursive: true, force: true });
const words = html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
console.log(`prerendered homepage: ${html.length} bytes, ~${words} words`);
