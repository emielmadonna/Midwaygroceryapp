/* global Square */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import {
  addLocalDateDays,
  buildSquarePaymentRequest,
  buildSquareVerificationDetails,
  checkoutAmountCents,
  createPaymentIdempotencyKey,
  dateRangeNights,
  normalizeDepartureDate,
} from './lib/public-checkout.js';
import { bookableMapSites as STATIC_RV_SITES, denormalizeMapSite } from './lib/rv-map-data.js';
import { defaultStoreHours } from './lib/default-hours.js';
import { buildStops, gestureLimit, pageTarget, settleTarget } from './lib/section-scroll.js';

// ─── Data ───────────────────────────────────────────────────────────────────
const API_ROOT = ['3000', '3002', '5173'].includes(window.location.port)
  ? 'http://127.0.0.1:3001/api'
  : '/api';

const COFFEE = {};
const EVENTS = [];
let squareSdkPromise;
const DAY_ORDER = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_LABELS = {
  sunday: 'Sun',
  monday: 'Mon',
  tuesday: 'Tue',
  wednesday: 'Wed',
  thursday: 'Thu',
  friday: 'Fri',
  saturday: 'Sat',
};
const FALLBACK_INSTAGRAM_SECTION = {
  key: 'instagram',
  enabled: true,
  title: 'Fresh from Midway.',
  copy: 'Live updates from the Midway Instagram account.',
  items: [],
};
const FALLBACK_SETTINGS = {
  businessName: 'Midway Gas & Grocery',
  phone: '(509) 596-1076',
  address: '14193 Chiwawa Loop RD, Leavenworth, WA 98826',
  timezone: 'America/Los_Angeles',
  instagramHandle: 'midwaygrocer',
  instagramUrl: 'https://www.instagram.com/midwaygrocer/',
  instagramFeed: [],
  sections: [FALLBACK_INSTAGRAM_SECTION],
};
// Single source of truth: src/lib/default-hours.js (shared with the server harness).
const FALLBACK_HOURS = defaultStoreHours();

// The store's own clock: "today" and "open now" follow Plain, WA — not the
// visitor's device time zone.
const STORE_TIMEZONE = 'America/Los_Angeles';
// The homepage HTML is built ahead of time. While the browser takes it over (hydration), every
// date and time is read from the build's clock, in US English and the store's time zone, so the
// first render matches the HTML exactly and nothing is rebuilt. Right after, the live clock resumes.
const clock = { frozen: null };
const freezeClock = (ms) => { clock.frozen = ms; };
const nowDate = () => (clock.frozen != null ? new Date(clock.frozen) : new Date());
const nowMs = () => nowDate().getTime();
const LOCALE = () => (clock.frozen != null ? 'en-US' : undefined);
const inStoreTz = (opts) => (clock.frozen != null ? { ...opts, timeZone: STORE_TIMEZONE } : opts);
const storeNowParts = (timeZone = STORE_TIMEZONE) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(nowDate()).map(part => [part.type, part.value]));
  return {
    day: String(parts.weekday || '').toLowerCase(),
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
};
const clockMinutes = (label = '') => {
  const match = String(label).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!match) return null;
  return ((Number(match[1]) % 12) + (match[3].toUpperCase() === 'PM' ? 12 : 0)) * 60 + Number(match[2] || 0);
};
const FALLBACK_RV_SITES = STATIC_RV_SITES.map(site => {
  const denormalized = denormalizeMapSite(site);
  return {
    ...denormalized,
    type: denormalized.type === 'back-in' ? 'back' : denormalized.type,
  };
});

const toMapSite = (site, availableIds = null) => ({
  id: site.id,
  siteNumber: site.siteNumber,
  x: site.mapX,
  y: site.mapY,
  w: site.mapWidth,
  h: site.mapHeight,
  rot: site.rotation || 0,
  amp: site.amp,
  hookup: site.hookup,
  type: site.type,
  shade: site.shade,
  feats: site.amenities || [],
  nightlyPriceCents: site.nightlyPriceCents,
  maxRvLengthFeet: site.maxRvLengthFeet,
  sku: site.sku,
  taken: availableIds ? !availableIds.has(site.id) : site.status !== 'active',
});

const emptyBootstrap = {
  settings: FALLBACK_SETTINGS,
  fuelPrices: [],
  products: [],
  events: EVENTS,
  hours: FALLBACK_HOURS,
  coffeeMenu: COFFEE,
  rvSites: FALLBACK_RV_SITES,
  rvAvailability: [],
  featureFlags: {
    fuel: false,
    products: false,
    rvBooking: true,
    events: false,
    coffee: false,
    hours: true,
    instagram: true,
  },
  source: 'static-fallback',
};

const money = (cents) => `$${(Number(cents || 0) / 100).toFixed(0)}`;
const moneyExact = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const telHref = (phone = '') => `tel:${String(phone).replace(/[^\d+]/g, '')}`;
const directionsHref = (address = '') => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
const MIDWAY_COORDS = '47.8188945,-120.7082358';
const GOOGLE_MAPS_EMBED_KEY = import.meta.env.VITE_GOOGLE_MAPS_EMBED_KEY || import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
const GOOGLE_MAPS_SHARE_EMBED_SRC = 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d2411.556640884445!2d-120.7109064!3d47.8186347!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x549b013d8d72a3dd%3A0x62d1c691d25b6866!2s14193%20Chiwawa%20Loop%20Road%2C%20Leavenworth%2C%20WA%2098826!5e1!3m2!1sen!2sus!4v1710000000000!5m2!1sen!2sus';
const mapEmbedHref = (address = '') => {
  if (!GOOGLE_MAPS_EMBED_KEY) return GOOGLE_MAPS_SHARE_EMBED_SRC;
  return 'https://www.google.com/maps/embed/v1/place'
    + `?key=${encodeURIComponent(GOOGLE_MAPS_EMBED_KEY)}`
    + `&q=${encodeURIComponent(address || MIDWAY_COORDS)}`
    + `&center=${MIDWAY_COORDS}`
    + '&zoom=18&maptype=satellite';
};
const dateInput = (offsetDays) => {
  if (clock.frozen != null) {
    const d = new Date(`${storeNowParts().date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  }
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
};

const normalizeHour = (hour = {}) => {
  const day = String(hour.day || hour.dayOfWeek || '').toLowerCase();
  if (!day) return null;
  const open = hour.open || hour.openTime || hour.open_time || '';
  const close = hour.close || hour.closeTime || hour.close_time || '';
  const closed = hour.closed === true || (!open && !close);
  if (closed) return { day, closed: true };
  if (!open || !close) return null;
  return { day, open, close };
};

const normalizedHours = (hours = []) => hours
  .map(normalizeHour)
  .filter(Boolean)
  .sort((a, b) => DAY_ORDER.indexOf(a.day) - DAY_ORDER.indexOf(b.day));

// Today's hours in the store time zone; a holiday entry for today wins.
const todayHour = (hours = [], specialHours = []) => {
  const now = storeNowParts();
  const special = (specialHours || []).find(row => row.date === now.date);
  if (special) return { day: now.day, ...special, special: true };
  return normalizedHours(hours).find(hour => hour.day === now.day) || null;
};
const isOpenNow = (hour) => {
  if (!hour || hour.closed) return false;
  const open = clockMinutes(hour.open);
  const close = clockMinutes(hour.close);
  if (open == null || close == null) return false;
  const { minutes } = storeNowParts();
  return close > open ? minutes >= open && minutes < close : minutes >= open || minutes < close;
};
const specialDateLabel = (date) => new Date(`${date}T12:00:00`).toLocaleDateString(LOCALE(), { weekday: 'short', month: 'short', day: 'numeric' });
const FUEL_LABELS = { unleaded: 'Unleaded', diesel: 'Diesel', premium: 'Premium', 'non-ethanol': 'Non-ethanol', propane: 'Propane' };
const fuelPhrase = (fuel) => {
  const names = (fuel?.types?.length ? fuel.types : ['unleaded', 'diesel']).map(type => FUEL_LABELS[type] || type);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} & ${names.at(-1)}` : names[0];
};

const hourLabel = (hour) => {
  if (!hour) return '';
  if (hour.closed) return 'Closed';
  return `${hour.open} - ${hour.close}`;
};
// "8:00 AM" / "7:00 PM" → "8–7" for the compact today-strip cell.
const compactHour = (hour) => {
  if (!hour || hour.closed) return 'Closed';
  const h = (t = '') => (String(t).match(/\d{1,2}/) || ['?'])[0];
  return `${h(hour.open)}–${h(hour.close)}`;
};
const dateLabel = () => nowDate().toLocaleDateString(LOCALE(), inStoreTz({
  weekday: 'short',
  month: 'short',
  day: 'numeric',
}));
const glyphUrl = (label) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 140"><rect width="220" height="140" fill="none"/><text x="110" y="78" text-anchor="middle" font-family="Arial, sans-serif" font-size="24" font-weight="700" fill="#11100E">${label}</text></svg>`)}")`;
const GLYPHS = Object.freeze({
  bottle: glyphUrl('BOTTLE'),
  bread: glyphUrl('BREAD'),
  coffee: glyphUrl('COFFEE'),
  fire: glyphUrl('FIRE'),
  jar: glyphUrl('JAR'),
  pump: glyphUrl('PUMP'),
});
const RV_RULES = [
  'RV sites are to be left clean.',
  'Campfires are allowed in provided fire pits only, when allowed.',
  'Picnic tables are not to be moved from site to site without permission.',
  'Pets are not allowed in cabins. No exceptions.',
  'Pets are allowed in your RV, but must be kept on a leash at all times when outside. You are responsible if your pet bites, and animals must be cleaned up after. Please do not let pets use the grass as a restroom.',
  'One vehicle and one tent are included per site. A second vehicle is $10 per night.',
  'Noise must be kept to a minimum. Quiet time begins at 10:00 PM.',
  'Off-road vehicles must be driven safely and slowly inside the park.',
  'The speed limit is under 5 MPH at all times for all drivers.',
  'Renters shall leave a credit card number for any damage caused.',
  'No fireworks.',
  'Alcohol is allowed in the RV park only.',
];
const RV_WAIVER_TEXT = 'I hereby waive and release, indemnify, hold harmless, and forever discharge Midway Village and Grocery and its agents, employees, affiliates, managers, volunteers, successors, and assigns of any and all claims, demands, debts, contracts, expenses, causes of action, lawsuits, damages, and liabilities of every kind and nature, whether known or unknown, in law or equity, that I ever had or may have arising from or in any way related to my participation in events or activities conducted by, on the premises of, or for the benefit of Midway Village and Grocery. This waiver does not apply to acts of gross negligence or intentional, willful, or wanton misconduct. By this waiver I assume any risk, take full responsibility, and waive any claims of personal injury, death, or damage to personal property associated with Midway Village and Grocery. I further agree that I and my party, guests, and friends will follow and respect all rules above and assume responsibility for watching and caring for minors, including guarding against all natural or man-made hazards whether expressly mentioned in this waiver and release or not.';

async function api(path, options = {}) {
  const response = await fetch(`${API_ROOT}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) {
    throw new Error(payload.error?.message || 'Request failed.');
  }
  return payload.data;
}

const loadSquareSdk = (environment = 'sandbox') => {
  const src = environment === 'production'
    ? 'https://web.squarecdn.com/v1/square.js'
    : 'https://sandbox.web.squarecdn.com/v1/square.js';
  if (window.Square) return Promise.resolve(window.Square);
  if (!squareSdkPromise) {
    squareSdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = () => window.Square ? resolve(window.Square) : reject(new Error('Square payment form is unavailable.'));
      script.onerror = () => reject(new Error('Square payment form failed to load.'));
      document.head.appendChild(script);
    });
  }
  return squareSdkPromise;
};

// ─── Placeholder image with glyph + label ──────────────────────────────────
const Ph = ({ g, label, dark }) => (
  <div className={`ph${dark ? ' dark' : ''}`} style={{ '--gly': GLYPHS[g] || GLYPHS.jar }}>
    <span className="lbl">{label}</span>
  </div>
);

const Photo = ({ src, alt, label }) => (
  <>
    <img src={src} alt={alt} loading="lazy" />
    <span className="photo-label">{label}</span>
  </>
);

const SquareMark = () => (
  <span className="square-mark" aria-label="Square checkout">
    <span className="square-mark__icon" aria-hidden="true" />
    <span>Square checkout</span>
  </span>
);

// ─── Scroll reveal hook ────────────────────────────────────────────────────
const useReveal = () => {
  useEffect(() => {
    const observed = new WeakSet();
    const io = new IntersectionObserver((es) => {
      es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { threshold: 0, rootMargin: '0px 0px -40px 0px' });

    const observeReveals = (root = document) => {
      root.querySelectorAll?.('.reveal').forEach(el => {
        if (observed.has(el) || el.classList.contains('in')) return;
        observed.add(el);
        io.observe(el);
      });
    };

    observeReveals();

    // Scroll-position fallback: IntersectionObserver can fail to fire for very
    // tall sections or in headless/odd-viewport contexts, leaving content stuck
    // at opacity:0. This guarantees anything reaching the viewport reveals.
    const revealInView = () => {
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      document.querySelectorAll('.reveal:not(.in)').forEach(el => {
        if (el.getBoundingClientRect().top < vh - 20) el.classList.add('in');
      });
    };
    revealInView();
    window.addEventListener('scroll', revealInView, { passive: true });
    window.addEventListener('resize', revealInView);

    const mutations = new MutationObserver(entries => {
      entries.forEach(entry => {
        entry.addedNodes.forEach(node => {
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          if (node.matches?.('.reveal') && !observed.has(node) && !node.classList.contains('in')) {
            observed.add(node);
            io.observe(node);
          }
          observeReveals(node);
        });
      });
    });
    mutations.observe(document.body, { childList: true, subtree: true });

    return () => {
      mutations.disconnect();
      io.disconnect();
      window.removeEventListener('scroll', revealInView);
      window.removeEventListener('resize', revealInView);
    };
  }, []);
};

// ─── Nav ──────────────────────────────────────────────────────────────────
const RING_C = 2 * Math.PI * 9;
const NavRing = ({ open = 0, total = 0 }) => {
  const [offset, setOffset] = useState(RING_C);
  const ratio = total ? open / total : 0;
  useEffect(() => {
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setOffset(ratio >= 1 ? 0 : RING_C * (1 - ratio))));
    return () => cancelAnimationFrame(id);
  }, [ratio]);
  const color = !total ? 'transparent' : ratio > 0.5 ? '#7BD88F' : ratio > 0.15 ? '#F2C14E' : '#E4483B';
  return (
    <svg className="nav-ring" width="26" height="26" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="rgba(241,240,235,.18)" strokeWidth="3.5" />
      <circle className="nav-ring-arc" cx="12" cy="12" r="9" fill="none" stroke={color} strokeWidth="3.5" strokeLinecap="butt"
        strokeDasharray={ratio >= 1 && offset === 0 ? 'none' : RING_C} strokeDashoffset={offset} transform="rotate(-90 12 12)"
        style={{ transition: 'stroke-dashoffset 1.1s cubic-bezier(.22,.7,.25,1)' }} />
    </svg>
  );
};

const Nav = ({ visible = {}, phone = '', address = '', openSites = 0, totalSites = 0 }) => {
  const [scrolled, setScrolled] = useState(false);
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    const f = () => setScrolled(window.scrollY > 40);
    window.addEventListener('scroll', f, { passive: true }); f();
    return () => window.removeEventListener('scroll', f);
  }, []);
  useEffect(() => {
    document.body.style.overflow = menu ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [menu]);
  const closeMenu = () => setMenu(false);
  return (
    <>
      <nav className={`nav${scrolled ? ' scrolled' : ''}`}>
        <a href="#top" aria-label="Midway home" className="nav-brand">
          <img src="/assets/midway-logo.png" alt="Midway Gas & Grocery" className="nav-logo" />
          <span className="nav-brand-sub">Plain, Washington</span>
        </a>
        <div className="nav-links">
          <a href="#today">Today</a>
          {visible.products && <a href="#order">Order Ahead</a>}
          {visible.coffee && <a href="#coffee">Coffee</a>}
          {visible.rvBooking && <a href="#stay">RV Sites</a>}
          {visible.events && <a href="#events">Events</a>}
          {visible.liveCam && <a href="#live">Live Cam</a>}
          <a href="#find">Find Us</a>
        </div>
        <div className="nav-actions">
          {phone && <a href={telHref(phone)} className="nav-action">Call</a>}
          {address && <a href={directionsHref(address)} target="_blank" rel="noreferrer" className="nav-action">Directions</a>}
          {visible.rvBooking && (
            <a href="#stay" className="nav-cta" aria-label={totalSites ? `${openSites} of ${totalSites} sites open — book a site` : 'Book a site'}>
              <NavRing open={openSites} total={totalSites} /><span className="nav-sep">·</span> Book Site <span className="arr">→</span>
            </a>
          )}
          <button type="button" className="nav-menu-btn" aria-label="Open menu" aria-expanded={menu} onClick={() => setMenu(true)}><span /><span /></button>
        </div>
      </nav>
      <div className={`mmenu${menu ? ' open' : ''}`} aria-hidden={!menu}>
        <div className="mmenu-top">
          <img src="/assets/midway-logo.png" alt="Midway Gas & Grocery" className="mmenu-logo" />
          <button type="button" className="mmenu-x" aria-label="Close menu" onClick={closeMenu}>✕</button>
        </div>
        <nav className="mmenu-links">
          <a href="#today" onClick={closeMenu}>Today</a>
          {visible.rvBooking && <a href="#stay" onClick={closeMenu}>RV &amp; tent sites</a>}
          {visible.liveCam && <a href="#live" onClick={closeMenu}>Live cam</a>}
          <a href="#find" onClick={closeMenu}>Find us</a>
          {visible.rvBooking && <a href="#manage" onClick={closeMenu}>Manage booking</a>}
        </nav>
        <div className="mmenu-acts">
          {phone && <a href={telHref(phone)} onClick={closeMenu}>Call the store</a>}
          {address && <a href={directionsHref(address)} target="_blank" rel="noreferrer" onClick={closeMenu}>Directions</a>}
        </div>
        {visible.rvBooking && <a className="mmenu-book" href="#stay" onClick={closeMenu}>Book a site →</a>}
      </div>
    </>
  );
};

// ─── Hero ─────────────────────────────────────────────────────────────────
const Hero = ({ flags = {}, heroImage = null, copy = {} }) => (
  <header id="top" className="hero hero-redesign">
    <img
      className="hero-bg"
      src={heroImage?.url || '/images/store-snow.jpg'}
      srcSet={heroImage?.url ? undefined : '/images/store-snow-1200.jpg 1200w, /images/store-snow.jpg 2000w'}
      sizes="100vw"
      alt={heroImage?.alt || 'Midway Gas & Grocery lit up on a snowy evening in Plain, Washington'}
    />
    <div className="hero-shade" aria-hidden="true" />
    <div className="hero-copy">
      <h1 className="hero-headline">{copy.heroHeadline || 'Gas, coffee, ice cream, and the essentials.'}</h1>
      <p className="hero-lede">{copy.heroLede || '+ Full-hookup campsites in Plain, Washington.'}</p>
      <div className="hero-actions">
        {flags.products && <a href="#order" className="hero-link hero-secondary">Order this week</a>}
      </div>
    </div>
  </header>
);

const updatedLabel = (iso) => (iso ? new Date(iso).toLocaleDateString(LOCALE(), inStoreTz({ month: 'short', day: 'numeric', year: 'numeric' })) : '');

// ─── Today cards ──────────────────────────────────────────────────────────
const TodayCards = ({ sites, bootstrap, loaded = true }) => {
  const today = todayHour(bootstrap.hours || [], bootstrap.specialHours || []);
  const open = sites.filter(s => !s.taken).length;
  const total = sites.length;
  const updated = updatedLabel(bootstrap.hoursUpdatedAt);
  const allDay = bootstrap.fuel?.open24h !== false;
  return (
    <section id="today" className="today-cards">
      <a className="tc" href="#find" title="See our full hours">
        <div className="tc-l">Store today <span className="tc-go">→</span></div>
        {!loaded ? <><div className="tc-v"><span className="skel skel-v" /></div><div className="tc-s"><span className="skel skel-s" /></div></> : <>
        <div className="tc-v">{compactHour(today)}</div>
        <div className="tc-s">
          {today?.closed ? `Closed today${today.note ? ` · ${today.note}` : ''}` : hourLabel(today).replace(' - ', ' – ')}
          {!today?.closed && today?.note ? ` · ${today.note}` : ''}
          {updated ? ` · updated ${updated}` : ''}
        </div></>}
      </a>
      <div className="tc tc-fuel">
        <div className="tc-l">Fuel</div>
        <div className="tc-v"><em>{allDay ? '24/7' : 'Fuel'}</em></div>
        <div className="tc-s">Unleaded, Non-Eth 91 &amp; Diesel.<br />Pay at the pump, any hour.</div>
      </div>
      {bootstrap.featureFlags?.rvBooking && total > 0 && (
        <a className="tc tc-camp" href="#stay">
          <div className="tc-l">Camp sites open <span className="tc-go">→</span></div>
          {loaded
            ? <><div className="tc-v"><span className="avail-n2">{open}</span><small>/<span className="avail-t">{total}</span></small></div>
              <div className="tc-bar"><i style={{ width: `${(open / total) * 100}%` }} /></div></>
            : <><div className="tc-v"><span className="skel skel-v" /></div><div className="tc-bar" /></>}
          <div className="tc-s">Full hookups &amp; tent sites. (Click Me)</div>
        </a>
      )}
    </section>
  );
};

// ─── Marquee ──────────────────────────────────────────────────────────────
const MARQUEE_ITEMS = ['24/7 fuel', 'unleaded', 'diesel', 'espresso', 'soft serve', 'scoop ice cream', 'groceries', 'beer & wine', 'bait & tackle', 'rv sites', 'ice', 'firewood', 'propane', 'plain, washington'];
const Marquee = () => (
  <div className="marquee">
    <div className="marquee-track">
      {[...Array(2)].map((_, k) => (
        <React.Fragment key={k}>
          {MARQUEE_ITEMS.map((item, i) => <span key={`${k}-${i}`}>{item}</span>)}
        </React.Fragment>
      ))}
    </div>
  </div>
);

// ─── Coffee menu ─────────────────────────────────────────────────────────
const lowestPrice = (items = []) => {
  const prices = items.flatMap(it => String(it.p || '').match(/\$\s*\d+(?:\.\d+)?/g) || []).map(p => Number(p.replace(/[^\d.]/g, '')));
  if (!prices.length) return '';
  const min = Math.min(...prices);
  return `from $${Number.isInteger(min) ? min : min.toFixed(2)}`;
};

// The menu starts closed: one card whose "Menu" title is the drop-down. Tapping
// it widens the card and folds out a single menu with every item as name … price, size underneath.
const Coffee = ({ menu = COFFEE }) => {
  const [open, setOpen] = useState(false);
  const sectionRef = useRef(null);
  // Folding the long menu shortens the page; go back to its title rather than land further down.
  const toggle = () => {
    if (open && sectionRef.current?.getBoundingClientRect().top < 0) sectionRef.current.scrollIntoView({ block: 'start' });
    setOpen(!open);
  };
  if (!menu || Object.keys(menu).length === 0) return null;
  const cats = Object.entries(menu).filter(([, items]) => (items || []).length);
  let n = 0;
  return (
  <section className={`section reveal coffee-section${open ? ' is-open' : ''}`} id="coffee" ref={sectionRef} style={{ background: 'var(--paper)' }}>
    <div className="menu-drop">
      <button type="button" className="menu-trigger" aria-expanded={open} aria-controls="coffee-menu" onClick={toggle}>
        <h2 className="menu-title">Menu</h2>
        <i className="menu-chevron" aria-hidden="true" />
      </button>
      <div className="menu-panel" id="coffee-menu" aria-hidden={!open}>
        <div className="menu-panel-inner">
          <div className="menu-sheet">
            {cats.map(([cat, items]) => (
              <div className="menu-group" key={cat}>
                <h3 className="menu-group-title">{cat}</h3>
                <ul className={`menu-items${items.length > 6 ? ' menu-items--two' : ''}`}>
                  {items.map(it => (
                    <li className="menu-item" key={it.n} style={{ '--i': n++ }}>
                      <span className="menu-item-n">{it.n}{it.d && <small>{it.d}</small>}</span>
                      <span className="menu-item-dots" aria-hidden="true" />
                      <span className="menu-item-p">{it.p}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  </section>
  );
};

// ─── Order ahead (Square catalog → cart → Square checkout) ──────────────────
const OrderPaymentForm = ({ session, customer, lines, onPay, onSuccess, onCancel }) => {
  const cardId = useMemo(() => `order-card-${session.orderCode}`, [session.orderCode]);
  const [card, setCard] = useState(null);
  const [payments, setPayments] = useState(null);
  const [status, setStatus] = useState('Preparing secure payment…');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const checkout = session.checkout || {};
  const amountCents = session.amountCents;

  useEffect(() => {
    let disposed = false;
    let mounted = null;
    (async () => {
      try {
        const square = await loadSquareSdk(checkout.environment);
        if (!square?.payments) throw new Error('Square payment form is unavailable.');
        const client = square.payments(checkout.applicationId, checkout.locationId);
        mounted = await client.card();
        await mounted.attach(`#${cardId}`);
        if (disposed) { mounted.destroy?.(); return; }
        setPayments(client);
        setCard(mounted);
        setStatus('Secure card form ready.');
      } catch (err) {
        setError(err.message || 'Square payment form is unavailable.');
        setStatus('');
      }
    })();
    return () => { disposed = true; mounted?.destroy?.(); };
  }, [checkout.environment, checkout.applicationId, checkout.locationId, cardId]);

  const submit = async () => {
    if (busy || !card) return;
    setBusy(true);
    setError('');
    try {
      const result = await card.tokenize();
      if (result.status !== 'OK') {
        throw new Error(result.errors?.map(e => e.message).filter(Boolean).join(' ') || 'Card details could not be verified.');
      }
      let verificationToken = null;
      if (payments?.verifyBuyer) {
        const verification = await payments.verifyBuyer(result.token, buildSquareVerificationDetails({ checkout, session: { guest: customer }, amountCents }));
        verificationToken = verification?.token || null;
      }
      const paid = await onPay({
        orderId: session.orderId,
        orderCode: session.orderCode,
        sourceId: result.token,
        verificationToken,
        idempotencyKey: createPaymentIdempotencyKey(session.orderCode, 'order'),
        customer,
        itemsSummary: lines.map(l => ({ name: l.p.name, quantity: l.qty, lineCents: l.p.priceCents * l.qty })),
      });
      onSuccess(paid);
    } catch (err) {
      setError(err.message || 'Payment failed. Please try again or call Midway.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-bg" onClick={onCancel}>
      <div className="modal payment-modal" onClick={e => e.stopPropagation()}>
        <button className="x" type="button" onClick={onCancel}>Close</button>
        <div className="payment-brand-row"><SquareMark /><span>Encrypted payment</span></div>
        <h3>Pay <em>securely.</em></h3>
        <p>Order {session.orderCode} · pickup Wednesday afternoon at the counter.</p>
        <div className="payment-summary"><span>{session.orderCode}</span><strong>{moneyExact(amountCents)}</strong></div>
        <div id={cardId} className="square-card-host" />
        {status && <div className="reserve-note" aria-live="polite">{status}</div>}
        {error && <div className="reserve-note" aria-live="polite" style={{ color: 'var(--oxide)' }}>{error}</div>}
        <button className="cta payment-submit" type="button" onClick={submit} disabled={busy || !card}>
          {busy ? 'Processing payment…' : `Pay ${moneyExact(amountCents)}`}
        </button>
      </div>
    </div>
  );
};

const OrderAhead = ({ products = [], onCheckout, onPay }) => {
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('All');
  const [page, setPage] = useState(1);
  const [cart, setCart] = useState({});
  const [customer, setCustomer] = useState({ name: '', phone: '', email: '' });
  const [session, setSession] = useState(null);
  const [confirmed, setConfirmed] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const byId = useMemo(() => new Map(products.map(p => [p.variationId || p.id, p])), [products]);
  const cats = useMemo(() => ['All', ...Array.from(new Set(products.map(p => p.category || 'Store')))], [products]);
  const filtered = useMemo(() => products.filter(p => {
    const c = p.category || 'Store';
    const matchC = cat === 'All' || c === cat;
    const matchQ = !q || (p.name + ' ' + c).toLowerCase().includes(q.toLowerCase());
    return matchC && matchQ;
  }), [products, q, cat]);
  const lines = useMemo(() => Object.entries(cart)
    .map(([id, qty]) => { const p = byId.get(id); return p ? { id, qty, p } : null; })
    .filter(Boolean), [cart, byId]);
  const totalCents = lines.reduce((s, l) => s + l.p.priceCents * l.qty, 0);
  const cartCount = lines.reduce((s, l) => s + l.qty, 0);
  const hasCart = lines.length > 0;

  const PAGE_SIZE = 18;
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  useEffect(() => { setPage(1); }, [q, cat]);

  if (!products.length) return null;

  const add = (id) => { setCart(c => ({ ...c, [id]: (c[id] || 0) + 1 })); setError(''); };
  const remove = (id) => setCart(c => { const n = { ...c }; const q = (n[id] || 0) - 1; if (q > 0) n[id] = q; else delete n[id]; return n; });
  const removeLine = (id) => setCart(c => { const n = { ...c }; delete n[id]; return n; });
  const clearCart = () => { setCart({}); setError(''); };

  const startCheckout = async () => {
    if (!hasCart || busy) return;
    if (!customer.name.trim() || !customer.email.trim()) { setError('Add your name and email for the pickup confirmation.'); return; }
    setBusy(true);
    setError('');
    try {
      const data = await onCheckout({ items: lines.map(l => ({ variationId: l.id, quantity: l.qty })), customer });
      setSession(data);
    } catch (err) {
      setError(err.message || 'Could not start checkout right now.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="section reveal" id="order">
      <div className="order-head">
        <div className="eyebrow" style={{ color: 'var(--oxide)' }}>New — weekly grocery order-ahead</div>
        <h2>Order by Monday noon. <em>Pick it up Wednesday.</em></h2>
        <p>Build your box from the Midway shelves and check out with Square by Monday at 12 PM. We shop and pack it midweek — ready at the counter Wednesday afternoon. Pickup only, every week.</p>
      </div>

      <div className="order-tools">
        <div className="pantry-search">
          <span className="ic">⌕</span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search the pantry — coffee, ice, bait…" />
          {q && <button onClick={() => setQ('')} style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--mute)' }}>clear ✕</button>}
        </div>
        <div className="pantry-chips">
          {cats.map(c => <button key={c} className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>{c}</button>)}
        </div>
      </div>
      <div className="pantry-count">
        {filtered.length === 0
          ? `0 of ${products.length} products`
          : `${(safePage - 1) * PAGE_SIZE + 1}–${Math.min(safePage * PAGE_SIZE, filtered.length)} of ${filtered.length}${cat === 'All' ? '' : ` in ${cat}`}`}
      </div>

      <div className="order-layout">
        <div className="order-grid-wrap">
        <div className="order-grid">
          {filtered.length === 0 && <div className="pantry-empty">Nothing matches — try the chips above.</div>}
          {pageItems.map(p => {
            const id = p.variationId || p.id;
            const qty = cart[id] || 0;
            return (
              <div className="order-card" key={id}>
                <div className="order-card-ph">
                  {p.imageUrl
                    ? <img className="order-card-img" src={p.imageUrl} alt={p.name || p.category || 'Midway store item'} loading="lazy" onError={e => { e.currentTarget.remove(); }} />
                    : <span className="order-card-ph-label">{p.category || 'Store'}</span>}
                  {qty > 0 && <span className="order-qty">{qty}</span>}
                </div>
                <div className="order-card-body">
                  <div className="order-card-name">{p.name}</div>
                  <div className="order-card-cat">{p.category || 'Store'}</div>
                  <div className="order-card-foot">
                    <span className="order-card-price">{moneyExact(p.priceCents)}</span>
                    <button className="order-add" onClick={() => add(id)}>Add +</button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        {pageCount > 1 && (
          <div className="order-pager">
            <button className="order-page-btn" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={safePage <= 1}>← Prev</button>
            <span className="order-page-label">Page {safePage} of {pageCount}</span>
            <button className="order-page-btn" onClick={() => setPage(p => Math.min(pageCount, p + 1))} disabled={safePage >= pageCount}>Next →</button>
          </div>
        )}
        </div>

        <aside className="order-cart">
          <div className="order-cart-head">
            <span>Your weekly box</span>
            {hasCart
              ? <button className="order-cart-clear" onClick={clearCart}>Clear</button>
              : <span className="order-cart-count">Empty</span>}
          </div>
          {hasCart ? (
            <>
              <div className="order-cart-lines">
                {lines.map(l => (
                  <div className="order-cart-line" key={l.id}>
                    <div className="order-line-info">
                      <span className="order-line-name">{l.p.name}</span>
                      <span className="order-line-price">{moneyExact(l.p.priceCents * l.qty)}</span>
                    </div>
                    <div className="order-line-controls">
                      <div className="order-qty-stepper">
                        <button onClick={() => remove(l.id)} aria-label="Remove one">−</button>
                        <span className="order-qty-num">{l.qty}</span>
                        <button onClick={() => add(l.id)} aria-label="Add one">+</button>
                      </div>
                      <button className="order-line-remove" onClick={() => removeLine(l.id)} aria-label="Remove item">Remove</button>
                    </div>
                  </div>
                ))}
              </div>
              <div className="order-total"><span>Total</span><strong>{moneyExact(totalCents)}</strong></div>
              <div className="order-fields">
                <input placeholder="Name" value={customer.name} onChange={e => setCustomer(c => ({ ...c, name: e.target.value }))} />
                <input placeholder="Mobile — for the ready text" value={customer.phone} onChange={e => setCustomer(c => ({ ...c, phone: e.target.value }))} />
                <input placeholder="Email — for the receipt" type="email" value={customer.email} onChange={e => setCustomer(c => ({ ...c, email: e.target.value }))} />
              </div>
              <div className="order-pickup">Pickup Wed afternoon · at the counter</div>
              <button className="cta" onClick={startCheckout} disabled={busy}>{busy ? 'Starting…' : 'Checkout with Square →'}</button>
              {error && <div className="reserve-note" style={{ color: 'var(--oxide)' }}>{error}</div>}
              <div className="order-cart-note">Order by Mon 12 PM · pickup Wed · no delivery.</div>
            </>
          ) : (
            <div className="order-cart-empty">Your box is empty.<br />Add provisions to start →</div>
          )}
        </aside>
      </div>

      {session && (
        <OrderPaymentForm
          session={session}
          customer={customer}
          lines={lines}
          onPay={onPay}
          onCancel={() => setSession(null)}
          onSuccess={(paid) => { setSession(null); setConfirmed(paid); setCart({}); }}
        />
      )}

      {confirmed && (
        <div className="modal-bg" onClick={() => setConfirmed(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <button className="x" onClick={() => setConfirmed(null)}>Close ✕</button>
            <h3>Order <em>received.</em></h3>
            <p>Your Square payment is complete. We'll have your box packed for pickup Wednesday afternoon at the counter — check your email for the receipt.</p>
            <div className="conf">Conf. {confirmed.orderCode}</div>
          </div>
        </div>
      )}
    </section>
  );
};

function iconForProduct(product) {
  const text = `${product.name} ${product.category || ''}`.toLowerCase();
  if (text.includes('coffee') || text.includes('espresso')) return 'coffee';
  if (text.includes('bread') || text.includes('bakery')) return 'bread';
  if (text.includes('fire') || text.includes('wood')) return 'fire';
  if (text.includes('fuel') || text.includes('diesel')) return 'pump';
  if (text.includes('wine') || text.includes('beer')) return 'bottle';
  return 'jar';
}

// ─── Site plan SVG ───────────────────────────────────────────────────────
const SitePlan = ({ sel, setSel, sites }) => {
  const sitePlanRef = useRef(null);
  const stageRef = useRef(null);
  const pointersRef = useRef(new Map());
  const gestureRef = useRef(null);
  const draggedRef = useRef(false);
  const movedRef = useRef(false);
  // Zoom/pan live in refs and are written straight to the SVG group's transform
  // via requestAnimationFrame — no React re-render of the (hundreds of) map nodes
  // per wheel/pinch tick, which keeps trackpad zoom smooth.
  const worldRef = useRef(null);
  const viewRef = useRef({ zoom: 1, x: 0, y: 0 });
  const rafRef = useRef(0);
  const selectedIds = Array.isArray(sel) ? sel : (sel ? [sel] : []);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds.join('|')]);

  const clampView = (zoom, x, y) => ({
    zoom,
    x: clamp(x, -1200 * (zoom - 1), 0),
    y: clamp(y, -800 * (zoom - 1), 0),
  });
  const applyTransform = () => {
    const v = viewRef.current;
    worldRef.current?.setAttribute('transform', `translate(${v.x} ${v.y}) scale(${v.zoom})`);
  };
  const scheduleApply = () => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => { rafRef.current = 0; applyTransform(); });
  };
  const setView = (zoom, x, y) => { viewRef.current = clampView(zoom, x, y); scheduleApply(); };
  const pointInViewBox = (clientX, clientY) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 600, y: 400 };
    return {
      x: ((clientX - rect.left) / rect.width) * 1200,
      y: ((clientY - rect.top) / rect.height) * 800,
    };
  };
  const zoomAt = (clientX, clientY, nextZoom) => {
    const v = viewRef.current;
    const targetZoom = clamp(nextZoom, 1, 4);
    if (targetZoom === v.zoom) return;
    const focal = pointInViewBox(clientX, clientY);
    const ratio = targetZoom / v.zoom;
    setView(targetZoom, focal.x - (focal.x - v.x) * ratio, focal.y - (focal.y - v.y) * ratio);
  };
  const pointerDistance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const pointerCenter = (a, b) => ({
    clientX: (a.clientX + b.clientX) / 2,
    clientY: (a.clientY + b.clientY) / 2,
  });
  const onWheel = (event) => {
    // A plain scroll over the map scrolls the page; pinch (ctrl+wheel) or ⌘/Ctrl-scroll zooms.
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    // exponential factor = smooth, consistent zoom regardless of delta magnitude
    // Mac trackpad pinch arrives as ctrl+wheel with tiny deltas — needs a much
    // larger multiplier than a mouse wheel to feel responsive.
    const intensity = event.ctrlKey ? 0.015 : 0.0025;
    zoomAt(event.clientX, event.clientY, viewRef.current.zoom * Math.exp(-event.deltaY * intensity));
  };
  useEffect(() => {
    const sitePlan = sitePlanRef.current;
    if (!sitePlan) return undefined;
    // Phones start zoomed in on the campground loop instead of the whole lot.
    if (sitePlan.clientWidth < 600) {
      const z = 1.5;
      viewRef.current = clampView(z, 640 - 640 * z, 440 - 440 * z);
    }
    applyTransform();
    sitePlan.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      sitePlan.removeEventListener('wheel', onWheel);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);
  const onPointerDown = (event) => {
    if (event.target.closest?.('.map-zoom, .legend')) return;
    draggedRef.current = false;
    movedRef.current = false;
    pointersRef.current.set(event.pointerId, {
      clientX: event.clientX,
      clientY: event.clientY,
    });
    const pointers = Array.from(pointersRef.current.values());
    const v = viewRef.current;
    if (pointers.length >= 2) {
      const [first, second] = pointers;
      const center = pointerCenter(first, second);
      gestureRef.current = {
        mode: 'pinch',
        startDistance: pointerDistance(first, second),
        startZoom: v.zoom,
        startPan: { x: v.x, y: v.y },
        startCenter: pointInViewBox(center.clientX, center.clientY),
      };
    } else {
      gestureRef.current = {
        mode: 'pan',
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPan: { x: v.x, y: v.y },
      };
    }
  };
  const onPointerMove = (event) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    const gesture = gestureRef.current;
    if (!gesture) return;
    const movement = gesture.mode === 'pan'
      ? Math.hypot(event.clientX - gesture.startClientX, event.clientY - gesture.startClientY)
      : 8;
    if (movement > 5) {
      draggedRef.current = true;
      movedRef.current = true;
    }
    pointersRef.current.set(event.pointerId, {
      clientX: event.clientX,
      clientY: event.clientY,
    });
    const rect = stageRef.current?.getBoundingClientRect();
    if (!gesture || !rect) return;
    const pointers = Array.from(pointersRef.current.values());
    if (gesture.mode === 'pinch' && pointers.length >= 2) {
      const [first, second] = pointers;
      const nextZoom = clamp(gesture.startZoom * (pointerDistance(first, second) / gesture.startDistance), 1, 4);
      const ratio = nextZoom / gesture.startZoom;
      setView(nextZoom,
        gesture.startCenter.x - (gesture.startCenter.x - gesture.startPan.x) * ratio,
        gesture.startCenter.y - (gesture.startCenter.y - gesture.startPan.y) * ratio);
      return;
    }
    if (gesture.mode === 'pan' && pointers.length === 1) {
      const dx = ((event.clientX - gesture.startClientX) / rect.width) * 1200;
      const dy = ((event.clientY - gesture.startClientY) / rect.height) * 800;
      setView(viewRef.current.zoom, gesture.startPan.x + dx, gesture.startPan.y + dy);
    }
  };
  const onPointerUp = (event) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size === 1) {
      const [remaining] = Array.from(pointersRef.current.values());
      gestureRef.current = {
        mode: 'pan',
        startClientX: remaining.clientX,
        startClientY: remaining.clientY,
        startPan: { x: viewRef.current.x, y: viewRef.current.y },
      };
    } else if (pointersRef.current.size === 0) {
      gestureRef.current = null;
    }
    window.setTimeout(() => {
      draggedRef.current = false;
      movedRef.current = false;
    }, 0);
  };
  const toggleSite = (siteId) => {
    setSel(current => {
      const currentIds = Array.isArray(current) ? current : (current ? [current] : []);
      return currentIds.includes(siteId)
        ? currentIds.filter(id => id !== siteId)
        : [...currentIds, siteId];
    });
  };

  const tree = (x, y, s = 1) => (
    <path key={`t${x}${y}`} d={`M${x} ${y-12*s} L${x-9*s} ${y+10*s} L${x-4*s} ${y+10*s} L${x-12*s} ${y+22*s} L${x-4*s} ${y+22*s} L${x-9*s} ${y+30*s} L${x+9*s} ${y+30*s} L${x+4*s} ${y+22*s} L${x+12*s} ${y+22*s} L${x+4*s} ${y+10*s} L${x+9*s} ${y+10*s} Z`}
       fill="#4A4936" opacity="0.42" />
  );

  return (
    <div
      ref={sitePlanRef}
      className="siteplan"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <svg ref={stageRef} className="stage" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid meet">
        <defs>
          <pattern id="forest" x="0" y="0" width="60" height="60" patternUnits="userSpaceOnUse">
            <path d="M30 8 L22 28 L26 28 L18 42 L26 42 L22 52 L38 52 L34 42 L42 42 L34 28 L38 28 Z" fill="#4A4936" opacity=".22"/>
          </pattern>
          <pattern id="water" x="0" y="0" width="40" height="14" patternUnits="userSpaceOnUse">
            <path d="M0 7 Q10 0 20 7 T40 7" stroke="#8AA39A" strokeWidth="1.2" fill="none" opacity=".7"/>
          </pattern>
          <pattern id="takenHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="8" height="8" fill="rgba(237,231,215,0.88)" />
            <path d="M0 0 L0 8" stroke="#7A776E" strokeWidth="2" opacity="0.72" />
          </pattern>
        </defs>

        <g className="map-world" ref={worldRef} transform="translate(0 0) scale(1)">
        <rect x="-360" y="-260" width="1920" height="1320" fill="#17171A"/>
        <rect x="-360" y="-260" width="1920" height="1320" fill="url(#forest)" opacity="0.5"/>

        {/* Store drive and RV loop */}
        <path d="M-80 150 L560 -42" stroke="#2A2925" strokeWidth="56" fill="none" strokeLinecap="round" opacity="0.9"/>
        <path d="M-80 150 L560 -42" stroke="#EDE7D7" strokeWidth="2" strokeDasharray="18 18" fill="none" opacity="0.8"/>
        <text x="84" y="106" fontFamily="JetBrains Mono" fontSize="11" letterSpacing="2" fill="#A6A49C" transform="rotate(-17 84 106)">CHIWAWA LOOP RD</text>

        <path d="M286 158 C318 232 346 266 372 300" stroke="#11100E" strokeWidth="32" fill="none" strokeLinecap="round" opacity="0.82"/>
        <path d="M286 158 C318 232 346 266 372 300" stroke="#EDE7D7" strokeWidth="2" strokeDasharray="7 11" fill="none"/>

        <path d="M372 300 C496 232 700 238 820 320 C922 392 908 566 780 650 C656 732 454 698 356 578 C272 476 288 374 372 300 Z"
              stroke="#11100E" strokeWidth="42" fill="none" strokeLinecap="round" strokeLinejoin="round" opacity="0.84"/>
        <path className="roadline" d="M372 300 C496 232 700 238 820 320 C922 392 908 566 780 650 C656 732 454 698 356 578 C272 476 288 374 372 300 Z"
              stroke="#EDE7D7" strokeWidth="2" strokeDasharray="7 11" fill="none"/>
        <path d="M430 364 C526 312 668 314 748 366 C812 408 802 522 724 582 C632 654 480 626 414 536 C358 458 368 400 430 364 Z"
              fill="#1E1E22" opacity="0.9"/>
        <path d="M456 392 C540 354 654 356 720 398 C764 430 760 500 706 548 C634 612 512 590 456 522 C414 468 414 420 456 392 Z"
              fill="none" stroke="#7A776E" strokeWidth="1.3" strokeDasharray="5 8" opacity="0.5"/>

        {/* Store and yard landmarks */}
        <g>
          <rect x="420" y="118" width="130" height="84" fill="#EDE7D7" stroke="#11100E" strokeWidth="2" rx="2"/>
          <path d="M420 118 L485 88 L550 118 Z" fill="#B0341E" stroke="#11100E" strokeWidth="2"/>
          <text x="485" y="168" fontFamily="Fraunces" fontSize="14" textAnchor="middle" fill="#11100E" fontStyle="italic">store</text>
          <text x="485" y="218" fontFamily="JetBrains Mono" fontSize="8.5" letterSpacing="1.6" textAnchor="middle" fill="#11100E">MIDWAY</text>
        </g>
        <g>
          <rect x="604" y="124" width="128" height="58" fill="#D7B895" stroke="#11100E" strokeWidth="2" rx="2"/>
          <text x="668" y="202" fontFamily="JetBrains Mono" fontSize="8.5" letterSpacing="1.6" textAnchor="middle" fill="#11100E">SHOP / YARD</text>
        </g>
        {/* Gas pump — above tan building */}
        <g transform="translate(668, 82)">
          <rect x="-10" y="-26" width="20" height="32" fill="#D7B895" stroke="#11100E" strokeWidth="1.5" rx="2"/>
          <rect x="-7" y="-23" width="14" height="9" fill="#192B22" rx="1"/>
          <path d="M10 -18 Q20 -18 20 -9" stroke="#11100E" strokeWidth="2" fill="none" strokeLinecap="round"/>
          <rect x="17" y="-11" width="5" height="2.5" fill="#11100E" rx="0.75"/>
          <text x="0" y="13" fontFamily="JetBrains Mono" fontSize="7" letterSpacing="1.2" textAnchor="middle" fill="#EDE7D7">24/7 GAS</text>
        </g>

        {/* Tent area marker */}
        <g>
          <rect x="456" y="392" width="284" height="220" fill="none" stroke="#A6A49C" strokeWidth="1.4" strokeDasharray="4 6" rx="8"/>
          <text x="598" y="624" fontFamily="JetBrains Mono" fontSize="8" letterSpacing="1.5" textAnchor="middle" fill="#A6A49C">TENT AREAS T01-T10</text>
        </g>

        {/* Trees */}
        {[[48,250],[52,470],[74,610],[132,660],[318,704],[420,744],[560,748],[736,744],[932,664],[978,548],[988,430],[982,300],[930,190],[820,148],[1100,210],[1128,330],[1138,470],[1122,628]].map(([x,y]) => tree(x, y, 1))}
        {[[430,420],[520,392],[642,386],[734,424],[710,560],[600,594],[486,560],[318,464],[304,560]].map(([x,y]) => tree(x, y, 0.7))}

        {/* Pads — enlarged for easier tapping */}
        {sites.map(s => {
          const isSel = selectedSet.has(s.id);
          const label = s.siteNumber || String(s.id).replace(/\D/g, '') || s.id;
          const padW = (s.w || 88) * 1.12;
          const padH = (s.h || 38) * 1.12;
          return (
            <g key={s.id}
               className={`pad${s.taken ? ' taken' : ''}${isSel ? ' sel pulse' : ''}`}
               transform={`translate(${s.x} ${s.y}) rotate(${s.rot})`}
               onClick={e => {
                 e.stopPropagation();
                 if (draggedRef.current || movedRef.current) return;
                 !s.taken && toggleSite(s.id);
               }}>
              <rect x={-padW/2} y={-padH/2} width={padW} height={padH} rx="5"
                    fill={s.type === 'tent' ? '#C5C3A2' : s.hookup === 'full' ? '#BFDBFE' : s.hookup === 'partial' ? '#FDE68A' : '#FECACA'}
                    stroke="#11100E" strokeWidth={isSel ? 3 : 1.6}/>
              {s.taken && (
                <rect className="taken-shade" x={-padW/2} y={-padH/2} width={padW} height={padH} rx="5" fill="url(#takenHatch)"/>
              )}
              <text x="0" y="1" fontFamily="Fraunces" fontSize="18" textAnchor="middle" fill="#11100E" dominantBaseline="middle">
                {String(label).padStart(2,'0')}
              </text>
              <text x="0" y="16" fontFamily="JetBrains Mono" fontSize="8" letterSpacing="1" textAnchor="middle" fill="#7A776E" dominantBaseline="middle">
                {s.amp}
              </text>
            </g>
          );
        })}
        </g>
      </svg>

      <div className="legend">
        <div className="l"><i className="open" /> Open</div>
        <div className="l"><i className="t" /> Taken</div>
        <div className="l"><i className="s" /> Selected</div>
        <div className="l"><i className="full" /> Full hookup (W/E/S)</div>
        <div className="l"><i className="partial" /> Water + electric</div>
        <div className="l"><i className="elec" /> Electric only</div>
      </div>
      <div className="map-zoom">
        <button type="button" aria-label="Zoom in" onClick={() => { const v = viewRef.current; const z = clamp(v.zoom * 1.4, 1, 4); setView(z, 600 - (600 - v.x) * (z / v.zoom), 400 - (400 - v.y) * (z / v.zoom)); }}>+</button>
        <button type="button" aria-label="Zoom out" onClick={() => { const v = viewRef.current; const z = clamp(v.zoom / 1.4, 1, 4); setView(z, 600 - (600 - v.x) * (z / v.zoom), 400 - (400 - v.y) * (z / v.zoom)); }}>−</button>
        <button type="button" aria-label="Show whole map" onClick={() => setView(1, 0, 0)}>⤢</button>
      </div>
      <div className="siteplan-hint" aria-hidden="true">
        <span className="siteplan-hint-ic">⤢</span> <span className="hint-mouse">Pinch or Ctrl-scroll to zoom · drag to pan</span><span className="hint-touch">Pinch to zoom · drag sideways to pan</span>
      </div>
    </div>
  );
};

// ─── Hookup booking ──────────────────────────────────────────────────────
const SquarePaymentForm = ({ session, onPay, onSuccess, onCancel, inline = false }) => {
  const cardContainerId = useMemo(() => `square-card-${session.bookingCode}`, [session.bookingCode]);
  const googlePayContainerId = useMemo(() => `google-pay-${session.bookingCode}`, [session.bookingCode]);
  const [card, setCard] = useState(null);
  const [applePay, setApplePay] = useState(null);
  const [googlePay, setGooglePay] = useState(null);
  const [payments, setPayments] = useState(null);
  const [status, setStatus] = useState('Preparing secure payment form...');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const checkout = session.checkout || {};
  const amountCents = checkoutAmountCents({ checkout, session });
  const amount = money(amountCents);
  const isPaymentLink = Boolean(checkout.checkoutUrl || session.checkoutUrl);
  const checkoutUrl = checkout.checkoutUrl || session.checkoutUrl || '';

  useEffect(() => {
    if (isPaymentLink) {
      setStatus('Secure Square checkout link ready.');
      return undefined;
    }
    let disposed = false;
    let mountedCard = null;
    let mountedApplePay = null;
    let mountedGooglePay = null;

    const setup = async () => {
      try {
        if (checkout.mode !== 'web-payments') throw new Error('Square Web Payments session is required.');

        const square = await loadSquareSdk(checkout.environment);
        if (!square?.payments) throw new Error('Square payment form is unavailable.');
        const paymentClient = square.payments(checkout.applicationId, checkout.locationId);
        mountedCard = await paymentClient.card();
        await mountedCard.attach(`#${cardContainerId}`);
        const paymentRequest = paymentClient.paymentRequest(
          buildSquarePaymentRequest({ checkout, amountCents }),
        );
        try {
          mountedApplePay = await paymentClient.applePay(paymentRequest);
        } catch (walletError) {
          mountedApplePay = null;
        }
        try {
          mountedGooglePay = await paymentClient.googlePay(paymentRequest);
          await mountedGooglePay.attach(`#${googlePayContainerId}`, {
            buttonColor: 'black',
            buttonType: 'pay',
          });
        } catch (walletError) {
          mountedGooglePay = null;
        }
        if (disposed) {
          mountedCard.destroy?.();
          mountedGooglePay?.destroy?.();
          return;
        }
        setPayments(paymentClient);
        setCard(mountedCard);
        setApplePay(mountedApplePay);
        setGooglePay(mountedGooglePay);
        setStatus('Secure card form ready.');
      } catch (err) {
        setError(err.message || 'Square payment form is unavailable.');
        setStatus('');
      }
    };

    setup();
    return () => {
      disposed = true;
      mountedCard?.destroy?.();
      mountedGooglePay?.destroy?.();
    };
  }, [checkout.mode, checkout.environment, checkout.applicationId, checkout.locationId, checkout.currency, amountCents, cardContainerId, googlePayContainerId, isPaymentLink]);

  const submitPayment = async (paymentMethod = card, methodLabel = 'card') => {
    if (busy) return;
    setError('');
    try {
      let sourceId = null;
      let verificationToken = null;
      if (!paymentMethod) throw new Error('The payment form is still loading.');
      setBusy(true);
      const result = await paymentMethod.tokenize();
      if (result.status !== 'OK') {
        const message = result.errors?.map(item => item.message).filter(Boolean).join(' ') || 'Card details could not be verified.';
        throw new Error(message);
      }
      sourceId = result.token;

      if (payments?.verifyBuyer) {
        const verification = await payments.verifyBuyer(
          sourceId,
          buildSquareVerificationDetails({ checkout, session, amountCents }),
        );
        verificationToken = verification?.token || null;
      }

      const paid = await onPay({
        bookingCode: session.bookingCode,
        sourceId,
        verificationToken,
        idempotencyKey: createPaymentIdempotencyKey(session.bookingCode, methodLabel),
      });
      onSuccess(paid);
    } catch (err) {
      setError(err.message || 'Payment failed. Please try again or call Midway.');
    } finally {
      setBusy(false);
    }
  };

  if (inline) {
    const wallets = Boolean(applePay || googlePay);
    return (
      <section className="q q-pay">
        <h3>Payment</h3>
        <div className="pay-total">
          <span>{formatSiteList(session.sites || [session.site])} · {session.nights} night{session.nights === 1 ? '' : 's'}</span>
          <strong>{amount}</strong>
        </div>
        {isPaymentLink ? (
          <button className="wiz-next" type="button" onClick={() => { window.location.href = checkoutUrl; }}>Open secure Square checkout →</button>
        ) : (
          <>
            <div className={`pay-wallets${applePay && googlePay ? ' two' : ''}`} hidden={!wallets}>
              {applePay && (
                <button className="apple-pay-button" type="button" aria-label={`Pay ${amount} with Apple Pay`} onClick={() => submitPayment(applePay, 'Apple Pay')} disabled={busy} />
              )}
              <div id={googlePayContainerId} className={`google-pay-host${googlePay ? '' : ' hidden'}`} onClick={() => googlePay && submitPayment(googlePay, 'Google Pay')} />
            </div>
            {wallets && <div className="pay-or">or pay with card</div>}
            <div id={cardContainerId} className="square-card-host" />
            {error && <p className="q-help pay-error" aria-live="polite">{error}</p>}
            <button className="wiz-next" type="button" onClick={() => submitPayment(card, 'Card')} disabled={busy || !card}>
              {busy ? 'Processing…' : card ? `Pay ${amount}` : 'Loading secure form…'}
            </button>
          </>
        )}
        <p className="q-help pay-secure"><SquareMark /> Secured by Square. Your site is held while you pay.</p>
        <button className="wiz-back" type="button" onClick={onCancel} disabled={busy}>Back</button>
      </section>
    );
  }

  return (
    <div className="modal-bg" onClick={onCancel}>
      <div className="modal payment-modal" onClick={e => e.stopPropagation()}>
        <button className="x" type="button" onClick={onCancel}>Close</button>
        <div className="payment-brand-row">
          <SquareMark />
          <span>Encrypted payment</span>
        </div>
        <h3>Pay <em>securely.</em></h3>
        <p>{formatSiteList(session.sites || [session.site])} {session.sites?.length > 1 ? 'are' : 'is'} held for {session.nights} nights. Payment confirms the booking.</p>
        <div className="payment-summary">
          <span>{session.bookingCode}</span>
          <strong>{amount}</strong>
        </div>
        {isPaymentLink ? (
          <>
            <button className="cta payment-submit" type="button" onClick={() => { window.location.href = checkoutUrl; }}>
              Open secure Square checkout
            </button>
            <div className="reserve-note">Square checkout may show card, Apple Pay, or Google Pay depending on your device, browser, and Square settings.</div>
          </>
        ) : (
          <>
            {applePay && (
              <button
                className="apple-pay-button"
                type="button"
                aria-label={`Pay ${amount} with Apple Pay`}
                onClick={() => submitPayment(applePay, 'Apple Pay')}
                disabled={busy}
              />
            )}
            <div
              id={googlePayContainerId}
              className={`google-pay-host${googlePay ? '' : ' hidden'}`}
              onClick={() => googlePay && submitPayment(googlePay, 'Google Pay')}
            />
            {(applePay || googlePay) && <div className="payment-divider"><span>or pay with card</span></div>}
            <div id={cardContainerId} className="square-card-host" />
            {status && <div className="reserve-note" aria-live="polite">{status}</div>}
            {error && <div className="reserve-note" aria-live="polite" style={{ color: 'var(--oxide)' }}>{error}</div>}
            <button className="cta payment-submit" type="button" onClick={() => submitPayment(card, 'Card')} disabled={busy || !card}>
              {busy ? 'Processing payment...' : `Pay ${amount}`}
            </button>
          </>
        )}
      </div>
    </div>
  );
};

const BookingAgreementPanel = ({
  waiverAccepted,
  quietHoursAccepted,
  setWaiverAccepted,
  setQuietHoursAccepted,
}) => {
  return (
    <div className="agreement-panel">
      <div className="agreement-topline">
        <span>Required</span>
        <strong>Before payment</strong>
      </div>
      <h3>Campground <em>agreement.</em></h3>
      <p>Read the rules and release, then check both boxes to continue. Every guest in your party is expected to follow these policies.</p>
      <div className="agreement-scroll" tabIndex="0">
        <ol>
          {RV_RULES.map(rule => <li key={rule}>{rule}</li>)}
        </ol>
        <div className="waiver-copy">
          <strong>Waiver and release</strong>
          <p>{RV_WAIVER_TEXT}</p>
        </div>
      </div>
      <div className="agreement-checks">
        <label className="booking-check">
          <input type="checkbox" checked={waiverAccepted} onChange={event => setWaiverAccepted(event.target.checked)} />
          <span>I have read and agree to the RV park rules and liability waiver.</span>
        </label>
        <label className="booking-check">
          <input type="checkbox" checked={quietHoursAccepted} onChange={event => setQuietHoursAccepted(event.target.checked)} />
          <span>I agree to quiet hours from 10:00 PM to 8:00 AM.</span>
        </label>
      </div>
    </div>
  );
};

const formatSiteList = (sites = []) => sites
  .filter(Boolean)
  .map(site => site.type === 'tent' ? site.siteNumber : `Site No. ${String(site.siteNumber || site.id || '').padStart(2,'0')}`)
  .join(', ');

// ─── Booking: map + one panel (site info → one question per screen → pay), and
// managing an existing booking happens in the same panel. ─────────────────
const SITE_TYPE_INFO = {
  full: { t: 'Full hookup RV pad', c: '#BFDBFE', f: ['water', 'elec', 'sewer'], n: 'Right behind the store: coffee, fuel, ice and firewood a short walk away.' },
  partial: { t: 'Water + electric RV pad', c: '#FDE68A', f: ['water', 'elec'], n: 'Water and power at the pad, steps from the store.' },
  electric: { t: 'Electric-only RV pad', c: '#FECACA', f: ['elec'], n: 'Power at the pad, steps from the store.' },
  tent: { t: 'Walk-in tent site', c: '#C5C3A2', f: [], n: 'On the center island, steps from coffee, fuel, ice and firewood.' },
};
const siteTypeKey = site => (site?.type === 'tent' ? 'tent' : site?.hookup === 'partial' ? 'partial' : site?.hookup === 'full' ? 'full' : 'electric');
const siteName = site => (site?.type === 'tent' ? String(site.siteNumber) : String(site?.siteNumber ?? '').padStart(2, '0'));
const siteLong = site => `${site?.type === 'tent' ? 'Tent site' : 'Site'} ${siteName(site)}`;
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseDay = s => new Date(`${s}T12:00:00`);
const longDay = s => (s ? parseDay(s).toLocaleDateString(LOCALE(), { weekday: 'short', month: 'short', day: 'numeric' }) : 'Pick a date');
const shortDay = s => parseDay(s).toLocaleDateString(LOCALE(), { month: 'short', day: 'numeric' });
const nightsBetween = (a, b) => (a && b ? Math.max(0, Math.round((parseDay(b) - parseDay(a)) / 864e5)) : 0);
const RIGS = ['Tent', 'Van / Truck', 'Trailer', 'Class C', 'Class A', 'Fifth Wheel'];
const RIG_VALUE = { Trailer: 'Travel Trailer' };

const RangeCalendar = ({ start, end, onPick, picking, setPicking, rowClass = 'rng' }) => {
  const [view, setView] = useState(() => { const d = parseDay(start || (clock.frozen != null ? storeNowParts().date : isoDay(new Date()))); d.setDate(1); return d; });
  const todayIso = clock.frozen != null ? storeNowParts().date : isoDay(new Date());
  const y = view.getFullYear();
  const m = view.getMonth();
  const lead = new Date(y, m, 1).getDay();
  const days = new Date(y, m + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < lead; i += 1) cells.push(<span key={`p${i}`} className="cal-pad" />);
  for (let d = 1; d <= days; d += 1) {
    const s = isoDay(new Date(y, m, d, 12));
    const c = ['cal-d'];
    if (s < todayIso) c.push('past');
    if (s === todayIso) c.push('today');
    if (s === start) c.push('start');
    if (end && s === end) c.push('end');
    if (end && s > start && s < end) c.push('mid');
    cells.push(
      <button key={s} type="button" className={c.join(' ')} disabled={s < todayIso} onClick={() => {
        if (picking === 'arrive' || !start || s <= start) { onPick(s, ''); setPicking('depart'); } else { onPick(start, s); setPicking('arrive'); }
      }}>{d}</button>,
    );
  }
  const move = delta => setView(v => { const n = new Date(v); n.setMonth(n.getMonth() + delta); return n; });
  return (
    <>
      <div className={`${rowClass}-row`}>
        <button type="button" className={`${rowClass}${picking === 'arrive' ? ' on' : ''}`} onClick={() => setPicking('arrive')}><small>Arrive</small><b>{longDay(start)}</b></button>
        <span className={`${rowClass}-arrow`}>→</span>
        <button type="button" className={`${rowClass}${picking === 'depart' ? ' on' : ''}`} onClick={() => setPicking('depart')}><small>Leave</small><b>{longDay(end)}</b></button>
      </div>
      <div className="cal" aria-label="Pick your dates">
        <div className="cal-head">
          <button type="button" className="cal-nav" aria-label="Previous month" onClick={() => move(-1)}>‹</button>
          <strong className="cal-title">{view.toLocaleDateString(LOCALE(), { month: 'long', year: 'numeric' })}</strong>
          <button type="button" className="cal-nav" aria-label="Next month" onClick={() => move(1)}>›</button>
        </div>
        <div className="cal-dow">{['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => <span key={i}>{d}</span>)}</div>
        <div className="cal-grid">{cells}</div>
      </div>
    </>
  );
};

const Stepper = ({ value, min, max, onChange, label }) => (
  <div className="stepper">
    <button type="button" aria-label={`Fewer ${label}`} onClick={() => onChange(clamp(value - 1, min, max))}>−</button>
    <output>{value}</output>
    <button type="button" aria-label={`More ${label}`} onClick={() => onChange(clamp(value + 1, min, max))}>+</button>
  </div>
);

const CHECK_ICON = <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>;

const SupplementPayForm = ({ bookingCode, diffCents, checkoutConfig, onPaid, onCancel }) => {
  const [card, setCard] = useState(null);
  const [status, setStatus] = useState('Loading secure payment form…');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const containerId = `sq-card-edit-${bookingCode}`;
  useEffect(() => {
    let mounted = true;
    let mountedCard = null;
    (async () => {
      try {
        if (checkoutConfig?.mode !== 'web-payments') { setStatus(''); setError('Payment is unavailable right now. Call the store to make this change.'); return; }
        const square = await loadSquareSdk(checkoutConfig.environment);
        const payments = square.payments(checkoutConfig.applicationId, checkoutConfig.locationId);
        mountedCard = await payments.card();
        await mountedCard.attach(`#${containerId}`);
        if (mounted) { setCard(mountedCard); setStatus(''); }
      } catch (err) {
        if (mounted) setError(err.message || 'Payment form unavailable.');
      }
    })();
    return () => { mounted = false; mountedCard?.destroy?.(); };
  }, []);
  const pay = async () => {
    setError(''); setBusy(true);
    try {
      const result = await card.tokenize();
      if (result.status !== 'OK') throw new Error(result.errors?.[0]?.message || 'Card declined.');
      await onPaid({ sourceId: result.token, idempotencyKey: createPaymentIdempotencyKey(bookingCode, 'edit') });
    } catch (err) {
      setError(err.message || 'Payment failed. Please try again.');
      setBusy(false);
    }
  };
  return (
    <div className="modal-bg" onClick={onCancel}>
      <div className="modal payment-modal" onClick={e => e.stopPropagation()}>
        <button className="x" type="button" onClick={onCancel}>Close</button>
        <h3>Pay <em>the difference.</em></h3>
        <p>This change adds <strong>{moneyExact(diffCents)}</strong>.</p>
        <div id={containerId} className="square-card-host" />
        {status && <div className="reserve-note">{status}</div>}
        {error && <div className="reserve-note" style={{ color: 'var(--oxide)' }}>{error}</div>}
        <button className="payment-submit" type="button" onClick={pay} disabled={busy || !card}>{busy ? 'Processing…' : `Pay ${moneyExact(diffCents)}`}</button>
      </div>
    </div>
  );
};

const ManageAction = ({ icon, title, sub, onClick, danger }) => (
  <button type="button" className={`mb-act ${danger ? 'danger' : ''}`} onClick={onClick}>
    <span className="mb-act-ic">{icon}</span>
    <span className="mb-act-t"><b>{title}</b><small>{sub}</small></span>
    <span className="mb-act-go">›</span>
  </button>
);

// Manage an existing booking: phone → email → your stay → change/cancel.
const ManageFlow = ({ sites, address, phone: storePhone, onClose, onSwitchSite, switchTarget, onChanged }) => {
  const [v, setV] = useState('phone');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [bookings, setBookings] = useState([]);
  const [booking, setBooking] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dates, setDates] = useState({ a: '', b: '' });
  const [picking, setPicking] = useState('arrive');
  const [people, setPeople] = useState(2);
  const [cars, setCars] = useState(1);
  const [preview, setPreview] = useState(null);
  const [pay, setPay] = useState(null);
  const [pendingPatch, setPendingPatch] = useState(null);
  const [cancelResult, setCancelResult] = useState(null);
  const go = next => { setError(''); setV(next); };

  const siteLabel = b => (b?.rvSiteIds || [b?.rvSiteId]).filter(Boolean).map(id => {
    const s = sites.find(x => x.id === id);
    return s ? siteLong(s) : id;
  }).join(', ');
  const siteKind = b => {
    const s = sites.find(x => x.id === (b?.rvSiteIds?.[0] || b?.rvSiteId));
    return s ? SITE_TYPE_INFO[siteTypeKey(s)].t : 'Camp site';
  };

  const find = async () => {
    setBusy(true); setError('');
    try {
      const list = await api('/bookings/lookup', { method: 'POST', body: JSON.stringify({ phone, email }) });
      const live = (list || []).filter(b => !['canceled', 'expired', 'refunded'].includes(b.status));
      if (!live.length) throw new Error('No upcoming booking matches that phone and email.');
      setBookings(live);
      openBooking(live[0]);
    } catch (err) {
      setError(err.message || 'Could not find your booking.');
    } finally { setBusy(false); }
  };
  const openBooking = b => {
    setBooking(b);
    setDates({ a: b.startDate, b: b.endDate });
    setPeople(b.guests || 1);
    setCars(b.vehicles || 1);
    go('booking');
  };

  const edit = async (patch, extra = {}) => {
    setBusy(true); setError('');
    try {
      const res = await fetch(`${API_ROOT}/bookings/${encodeURIComponent(booking.bookingCode)}/edit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, email, ...patch, ...extra }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 402 && body?.data?.diffCents) { setPendingPatch(patch); setPay({ diffCents: body.data.diffCents, checkoutConfig: body.data.checkoutConfig }); return; }
      if (!res.ok || body.ok === false) throw new Error(body?.error?.message || 'Could not save that change.');
      if (patch.preview) { setPreview(body.data); return; }
      setBooking(body.data.booking);
      setPay(null); setPendingPatch(null); setPreview(null);
      onChanged?.();
      go('saved');
    } catch (err) {
      setError(err.message || 'Could not save that change.');
    } finally { setBusy(false); }
  };

  // Price the new dates as soon as both are picked.
  useEffect(() => {
    setPreview(null);
    if (v !== 'dates' || !booking || !dates.a || !dates.b || (dates.a === booking.startDate && dates.b === booking.endDate)) return;
    edit({ startDate: dates.a, endDate: dates.b, preview: true });
  }, [v, dates.a, dates.b]);

  // "Switch site": the guest picks a pad on the map, then confirms here.
  useEffect(() => {
    if (switchTarget && booking) go('site-confirm');
  }, [switchTarget?.id]);

  const cancel = async () => {
    setBusy(true); setError('');
    try {
      const data = await api(`/bookings/${encodeURIComponent(booking.bookingCode)}/cancel`, { method: 'POST', body: JSON.stringify({ phone, email }) });
      setCancelResult(data);
      onChanged?.();
      go('cancelled');
    } catch (err) {
      setError(err.message || 'Could not cancel. Please call the store.');
    } finally { setBusy(false); }
  };

  const n = nightsBetween(dates.a, dates.b);
  const daysOut = booking ? Math.floor((parseDay(booking.startDate) - nowDate()) / 86400000) : 0;
  const refundLine = daysOut >= 30 ? 'You get a full refund.' : daysOut >= 14 ? 'You get a 50% refund (arrival is 14–30 days out).' : 'Arrival is within 14 days, so no refund applies.';
  const back = <div className="sp-head"><button type="button" className="sp-back" onClick={() => go('booking')}>‹ Your stay</button></div>;
  const err = error && <p className="q-help" style={{ color: 'var(--oxide)' }}>{error}</p>;

  return (
    <div className="sp-manage">
      {v === 'phone' && (
        <section className="mq">
          <div className="sp-head"><button type="button" className="sp-back" onClick={onClose}>‹ Back to the map</button></div>
          <h3>Find your booking</h3>
          <p className="q-help">Enter the phone number you booked with.</p>
          <input className="q-in mb-in" type="tel" autoComplete="tel" placeholder="Phone number" value={phone} onChange={e => setPhone(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && phone.replace(/\D/g, '').length >= 7) go('email'); }} />
          <button className="wiz-next" type="button" disabled={phone.replace(/\D/g, '').length < 7} onClick={() => go('email')}>Next</button>
        </section>
      )}
      {v === 'email' && (
        <section className="mq">
          <div className="sp-head"><button type="button" className="sp-back" onClick={() => go('phone')}>‹ Phone number</button></div>
          <h3>And your email</h3>
          <p className="q-help">The one on your confirmation. Together they prove it’s your booking.</p>
          <input className="q-in mb-in" type="email" autoComplete="email" placeholder="you@example.com" value={email} onChange={e => setEmail(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && email.includes('@')) find(); }} />
          {err}
          <button className="wiz-next" type="button" disabled={!email.includes('@') || busy} onClick={find}>{busy ? 'Finding…' : 'Find my booking'}</button>
        </section>
      )}
      {v === 'booking' && booking && (
        <section className="mq">
          <div className="sp-top">
            <div><div className="sp-kicker">Your stay · #{booking.bookingCode}</div><div className="sp-name">{siteLabel(booking)}</div></div>
            <span className="sp-status"><i /><span className="mb-state">{booking.status === 'canceled' ? 'Cancelled' : 'Confirmed'}</span></span>
          </div>
          <dl className="mb-sum">
            <div><dt>Dates</dt><dd className="mb-dates">{longDay(booking.startDate)} → {longDay(booking.endDate)} · {booking.nights} night{booking.nights === 1 ? '' : 's'}</dd></div>
            <div><dt>Site</dt><dd>{siteKind(booking)}</dd></div>
            <div><dt>Guests</dt><dd className="mb-guests">{booking.guests || 1} {(booking.guests || 1) === 1 ? 'person' : 'people'} · {booking.vehicles || 1} vehicle{(booking.vehicles || 1) === 1 ? '' : 's'}</dd></div>
          </dl>
          {bookings.length > 1 && (
            <div className="mb-quick">{bookings.filter(b => b.bookingCode !== booking.bookingCode).slice(0, 2).map(b => <a key={b.bookingCode} href="#stay" onClick={e => { e.preventDefault(); openBooking(b); }}>#{b.bookingCode} · {shortDay(b.startDate)}</a>)}</div>
          )}
          <div className="mb-acts">
            <ManageAction icon="📅" title="Change dates" sub="Pick new arrival or leave days" onClick={() => { setPicking('arrive'); go('dates'); }} />
            <ManageAction icon="🗺️" title="Switch site" sub="Choose a different pad on the map" onClick={() => go('site')} />
            <ManageAction icon="👥" title="Guests & vehicles" sub="Add people or an extra vehicle" onClick={() => go('guests')} />
            <ManageAction icon="✕" title="Cancel booking" sub="We'll email you a confirmation" danger onClick={() => go('cancel')} />
          </div>
          <div className="mb-quick">
            {address && <a href={directionsHref(address)} target="_blank" rel="noopener">Directions</a>}
            {storePhone && <a href={telHref(storePhone)}>Call the store</a>}
          </div>
        </section>
      )}
      {v === 'dates' && booking && (
        <section className="mq">
          {back}
          <h3>Pick new dates</h3>
          <RangeCalendar start={dates.a} end={dates.b} picking={picking} setPicking={setPicking} rowClass="rng-m" onPick={(a, b) => setDates({ a, b })} />
          <p className="q-help q-nights">
            {!dates.b ? 'Now tap your leave date.'
              : busy && !preview ? 'Checking the price…'
                : preview ? `${n} night${n === 1 ? '' : 's'} · ${preview.diffCents > 0 ? `${moneyExact(preview.diffCents)} more` : preview.diffCents < 0 ? `${moneyExact(-preview.diffCents)} back to your card` : 'no change in price'}`
                  : `${n} night${n === 1 ? '' : 's'}`}
          </p>
          {err}
          <button className="wiz-next mb-save-dates" type="button" disabled={!n || busy || (dates.a === booking.startDate && dates.b === booking.endDate)} onClick={() => edit({ startDate: dates.a, endDate: dates.b })}>Save new dates</button>
        </section>
      )}
      {v === 'site' && (
        <section className="mq">
          {back}
          <h3>Switch to another site</h3>
          <p className="q-help">Tap any free pad on the map and it swaps straight into this booking. Your dates stay the same.</p>
          <button className="wiz-next" type="button" onClick={() => onSwitchSite?.()}>Pick on the map</button>
        </section>
      )}
      {v === 'site-confirm' && switchTarget && (
        <section className="mq">
          {back}
          <h3>Move to {siteLong(switchTarget)}?</h3>
          <p className="q-help">{SITE_TYPE_INFO[siteTypeKey(switchTarget)].t}. Same dates: {shortDay(booking.startDate)} – {shortDay(booking.endDate)}.</p>
          {err}
          <button className="wiz-next" type="button" disabled={busy} onClick={() => edit({ siteIds: [switchTarget.id] })}>{busy ? 'Saving…' : `Switch to ${siteLong(switchTarget)}`}</button>
        </section>
      )}
      {v === 'guests' && (
        <section className="mq">
          {back}
          <h3>Guests &amp; vehicles</h3>
          <div className="wiz-row"><span>People</span><Stepper value={people} min={1} max={8} label="people" onChange={setPeople} /></div>
          <div className="wiz-row"><span>Vehicles <small>1 included, $10 each extra</small></span><Stepper value={cars} min={1} max={6} label="vehicles" onChange={setCars} /></div>
          {err}
          <button className="wiz-next mb-save-guests" type="button" disabled={busy} onClick={() => edit({ guests: people, vehicles: cars })}>{busy ? 'Saving…' : 'Save'}</button>
        </section>
      )}
      {v === 'cancel' && booking && (
        <section className="mq">
          {back}
          <h3>Cancel your stay?</h3>
          <p className="q-help">{siteLabel(booking)} · <span className="mb-dates-short">{shortDay(booking.startDate)} – {shortDay(booking.endDate)}</span>. {refundLine} We’ll email you a confirmation right away.</p>
          {err}
          <button className="mb-danger" type="button" disabled={busy} onClick={cancel}>{busy ? 'Cancelling…' : 'Yes, cancel my booking'}</button>
          <button className="wiz-back" type="button" onClick={() => go('booking')}>Keep my booking</button>
        </section>
      )}
      {v === 'saved' && (
        <section className="mq mb-done">
          <span className="mb-done-ic">{CHECK_ICON}</span>
          <h3>All set.</h3>
          <p className="q-help">Your changes are saved and we’ve emailed you the updated details.</p>
          <button className="wiz-next" type="button" onClick={() => go('booking')}>Back to your stay</button>
        </section>
      )}
      {v === 'cancelled' && (
        <section className="mq mb-done">
          <span className="mb-done-ic off">{CHECK_ICON}</span>
          <h3>Booking cancelled.</h3>
          <p className="q-help">{cancelResult?.refundCents > 0 ? `${moneyExact(cancelResult.refundCents)} is on its way back to your card. ` : ''}Sorry to miss you. A confirmation is on its way to your email.</p>
          <button className="wiz-next" type="button" onClick={onClose}>Book another stay</button>
        </section>
      )}
      {pay && (
        <SupplementPayForm
          bookingCode={booking.bookingCode}
          diffCents={pay.diffCents}
          checkoutConfig={pay.checkoutConfig}
          onCancel={() => { setPay(null); setPendingPatch(null); }}
          onPaid={payment => edit(pendingPatch, payment)}
        />
      )}
    </div>
  );
};

const Stay = ({ sites, fuelPrices = [], phone = '', address = '', onCheckout, onPay, onDriverLicenseUpload, onReleaseHold, onDateRangeChange, onRefresh }) => {
  const [sel, setSel] = useState([]);
  const [focusId, setFocusId] = useState(null);
  const [view, setView] = useState('idle'); // idle | info | form | manage
  const [stepIndex, setStepIndex] = useState(0);
  const [arr, setArr] = useState(dateInput(1));
  const [dep, setDep] = useState(dateInput(4));
  const [picking, setPicking] = useState('arrive');
  const [rig, setRig] = useState('');
  const [heads, setHeads] = useState(2);
  const [vehicles, setVehicles] = useState(1);
  const [guest, setGuest] = useState({ name: '', phone: '', email: '' });
  const [waiverAccepted, setWaiverAccepted] = useState(false);
  const [quietHoursAccepted, setQuietHoursAccepted] = useState(false);
  const [driverLicenseFile, setDriverLicenseFile] = useState(null);
  const [licenseStatus, setLicenseStatus] = useState('');
  const [confirmed, setConfirmed] = useState(null);
  const [paymentSession, setPaymentSession] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [squareQuote, setSquareQuote] = useState(null);
  const [quoteError, setQuoteError] = useState('');
  const [switching, setSwitching] = useState(false);
  const [switchTarget, setSwitchTarget] = useState(null);
  const panelRef = useRef(null);

  const STEPS = ['dates', 'setup', 'review', 'guest', 'rules', 'pay'];
  const step = STEPS[stepIndex];
  // Several sites can be booked together: tap more pads on the map.
  const selSites = sel.map(id => sites.find(s => s.id === id)).filter(Boolean);
  const selSite = selSites.find(s => s.id === focusId) || selSites[selSites.length - 1] || null;
  const multi = selSites.length > 1;
  const allTents = selSites.length > 0 && selSites.every(s => s.type === 'tent');
  const sitesLabel = multi ? `${selSites.length} sites` : (selSite ? siteLong(selSite) : '');
  const info = SITE_TYPE_INFO[siteTypeKey(selSite)];
  const nights = nightsBetween(arr, dep);
  const vehicleCount = clamp(vehicles, 1, 6);
  const totalCents = selSites.reduce((sum, s) => sum + (s.nightlyPriceCents || 0), 0) * Math.max(1, nights) + Math.max(0, vehicleCount - 1) * 1000;

  useEffect(() => { if (arr && dep) onDateRangeChange?.(arr, dep); }, [arr, dep]);

  // Map selection drives the panel: one site at a time.
  const pickSite = next => {
    const ids = typeof next === 'function' ? next(sel) : next;
    const id = ids.find(x => !sel.includes(x)) || null;
    if (switching) {
      const site = sites.find(s => s.id === id);
      if (site && !site.taken) { setSwitchTarget(site); setSwitching(false); setView('manage'); }
      return;
    }
    const removed = sel.find(x => !ids.includes(x)) || null;
    const nextSel = id ? [...sel, id] : sel.filter(x => x !== removed);
    setSel(nextSel);
    setFocusId(id || nextSel[nextSel.length - 1] || null);
    setView(nextSel.length ? 'info' : 'idle');
    if (id && window.innerWidth < 861) setTimeout(() => panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 0);
  };
  const removeSite = id => {
    const nextSel = sel.filter(x => x !== id);
    setSel(nextSel);
    setFocusId(nextSel[nextSel.length - 1] || null);
    if (!nextSel.length) setView('idle');
  };
  const close = () => { setSel([]); setFocusId(null); setView('idle'); setSwitching(false); };
  const openManage = () => { setSel([]); setFocusId(null); setSwitchTarget(null); setView('manage'); };
  useEffect(() => {
    const onHash = e => {
      const a = e.target.closest?.('a[href="#manage"], a[href="/#manage"]');
      if (!a) return;
      e.preventDefault();
      openManage();
      panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    document.addEventListener('click', onHash);
    if (window.location.hash === '#manage') { openManage(); setTimeout(() => panelRef.current?.scrollIntoView({ block: 'center' }), 300); }
    return () => document.removeEventListener('click', onHash);
  }, []);

  useEffect(() => {
    setSquareQuote(null); setQuoteError('');
    if (step !== 'pay' || !selSites.length || !nights) return undefined;
    let cancelled = false;
    api('/bookings/quote', { method: 'POST', body: JSON.stringify({ siteId: sel[0], siteIds: sel, startDate: arr, endDate: dep, guests: heads, vehicles: vehicleCount }) })
      .then(q => { if (!cancelled) setSquareQuote(q); })
      .catch(err => { if (!cancelled) setQuoteError(err.message || 'Could not get the total from Square.'); });
    return () => { cancelled = true; };
  }, [step, sel.join(','), arr, dep, heads, vehicleCount]);

  // Each step starts at its own top: inside the panel on a computer, and on a phone (where steps
  // differ in height) by bringing the panel up under the nav when part of it is out of view.
  const firstPanel = useRef(true);
  useEffect(() => {
    if (firstPanel.current) { firstPanel.current = false; return; }
    const panel = panelRef.current;
    if (!panel) return;
    panel.scrollTop = 0;
    const { top, bottom } = panel.getBoundingClientRect();
    if (window.innerWidth < 861 && view !== 'idle' && view !== 'info' && (top < 70 || bottom > window.innerHeight)) {
      panel.scrollIntoView({ block: bottom - top > window.innerHeight - 90 ? 'start' : 'nearest' });
    }
  }, [view, stepIndex, !!paymentSession]);

  const guestReady = Boolean(guest.name.trim() && guest.phone.trim() && /@/.test(guest.email) && driverLicenseFile);
  const show = i => { setError(''); if (i < 0) { setView('info'); return; } setStepIndex(clamp(i, 0, STEPS.length - 1)); };
  const rigLabel = rig || (allTents ? 'Tent' : '');

  const confirm = async () => {
    if (busy || !selSites.length) return;
    setBusy(true); setError('');
    try {
      const checkout = await onCheckout({
        siteId: sel[0], siteIds: sel, startDate: arr, endDate: dep, guests: heads, vehicles: vehicleCount,
        rig: RIG_VALUE[rigLabel] || rigLabel || 'Tent',
        customer: { ...guest, waiverAccepted, marketingConsent: true, reminderConsent: true, quietHoursAccepted },
      });
      if (driverLicenseFile && onDriverLicenseUpload) {
        setLicenseStatus('Uploading driver license…');
        await onDriverLicenseUpload(checkout.bookingCode, driverLicenseFile);
        setLicenseStatus('');
      }
      setPaymentSession({ ...checkout, site: selSites[0], sites: selSites, guest, arr, dep, nights, rig: rigLabel, heads });
    } catch (err) {
      setError(err.message || 'Checkout is unavailable right now.');
    } finally { setBusy(false); }
  };
  const cancelPaymentSession = async () => {
    const session = paymentSession;
    setPaymentSession(null);
    if (session?.hold?.id && onReleaseHold) {
      try { await onReleaseHold(session.hold.id); onDateRangeChange?.(arr, dep); } catch (err) { setError(err.message || 'Could not release the hold. It will expire on its own.'); }
    }
  };

  const reviewRows = [
    ['Dates', `${shortDay(arr)} – ${shortDay(dep)} · ${nights} night${nights === 1 ? '' : 's'}`, 0],
    [multi ? 'Sites' : 'Site', selSites.length ? selSites.map(siteName).join(', ') : '—', -1],
    ['Bringing', rigLabel || '—', 1],
  ];

  return (
    <section className="section reveal booking-section" id="stay" style={{ background: 'var(--paper)' }}>
      <div className="head">
        <h2>Reserve your <em>site.</em></h2>
        <p>Full-hookup RV pads and walk-in tent areas right behind Midway. <br /><br />Full hookups include water, septic, and electricity; tent areas T01–T10 sit on the center island, steps from coffee, fuel, ice, and firewood.</p>
        <p style={{ marginTop: 12, fontSize: 15, color: 'var(--ink-2)' }}>
          More about our <a href="/rv-park" style={{ color: 'var(--ink)', textDecoration: 'underline' }}>RV park near Leavenworth</a> and <a href="/tent-camping" style={{ color: 'var(--ink)', textDecoration: 'underline' }}>tent camping near Lake Wenatchee</a>.
        </p>
      </div>

      <div className="book-wrap">
        <SitePlan sel={switching ? [] : sel} setSel={pickSite} sites={sites} />

        <div className="book-form wiz" data-view={view} data-step={stepIndex} ref={panelRef}>
          <div className="sp-idle">
            <div className="sp-pin" aria-hidden="true"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z" fill="none" stroke="currentColor" strokeWidth="1.8" /><circle cx="12" cy="10" r="2.6" fill="currentColor" /></svg></div>
            <h3>{switching ? 'Tap the pad you want to move to.' : 'Pick a site on the map.'}</h3>
            {switching
              ? <button type="button" className="sp-manage-btn" onClick={() => { setSwitching(false); setView('manage'); }}>Back to your stay</button>
              : <><span className="sp-or">Or</span><button type="button" className="sp-manage-btn" onClick={openManage}>Manage your booking</button></>}
          </div>

          {selSite && (
            <div className="sp-info">
              <div className="sp-top">
                <div><div className="sp-kicker">{selSite.type === 'tent' ? 'Tent site' : 'Site'}</div><div className="sp-name">{siteName(selSite)}</div></div>
                <span className="sp-status"><i />Open</span>
                <button type="button" className="sp-x" aria-label="Close" onClick={close}>×</button>
              </div>
              <div className="sp-type"><i className="sp-swatch" style={{ background: info.c }} /><span className="sp-type-t">{info.t}</span></div>
              <ul className="sp-feats">
                {[['water', 'Water'], ['elec', 'Electric'], ['sewer', 'Sewer']].map(([k, label]) => {
                  const on = info.f.includes(k);
                  return <li key={k} className={on ? 'on' : ''} data-f={k}><span className="sp-ic">{on ? '✓' : '–'}</span>{label}</li>;
                })}
              </ul>
              <p className="sp-note">{info.n}{selSite.nightlyPriceCents ? ` ${money(selSite.nightlyPriceCents)}/night.` : ''}{selSite.type !== 'tent' && selSite.maxRvLengthFeet ? ` Fits rigs up to ${selSite.maxRvLengthFeet} ft.` : ''}</p>
              <div className="sp-picked">
                <div className="sp-picked-l">{multi ? 'Booking together' : 'Booking more than one?'}</div>
                {multi && (
                  <ul className="sp-chips">
                    {selSites.map(s => (
                      <li key={s.id} className={s.id === selSite.id ? 'on' : ''}>
                        <button type="button" className="sp-chip" onClick={() => setFocusId(s.id)}>{siteName(s)}</button>
                        <button type="button" className="sp-chip-x" aria-label={`Remove ${siteLong(s)}`} onClick={() => removeSite(s.id)}>×</button>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="sp-picked-help">Tap more open sites on the map to add them.</p>
              </div>
              <button type="button" className="sp-book" onClick={() => { show(0); setView('form'); }}>
                {multi ? <>Book <span className="sp-book-n">{selSites.length} sites</span> →</> : <>Book site <span className="sp-book-n">{siteName(selSite)}</span> →</>}
              </button>
            </div>
          )}

          {selSite && (
            <div className="sp-form">
              <div className="sp-head">
                <button type="button" className="sp-back" onClick={() => setView('info')}>‹ <span className="sp-head-n">{sitesLabel}</span></button>
                <button type="button" className="sp-x" aria-label="Close" onClick={close}>×</button>
              </div>
              <div className="wiz-bar"><i style={{ width: `${((stepIndex + 1) / STEPS.length) * 100}%` }} /></div>

              {step === 'dates' && (
                <section className="q">
                  <h3>When are you staying?</h3>
                  <RangeCalendar start={arr} end={dep} picking={picking} setPicking={setPicking} onPick={(a, b) => { setArr(a); setDep(b); }} />
                  <div className="cal-foot">
                    <p className="q-help q-nights">{dep ? `${nights} night${nights === 1 ? '' : 's'}` : 'Now tap your leave date.'}</p>
                    <button className="wiz-next" type="button" disabled={!nights} onClick={() => show(allTents ? 2 : 1)}>Next</button>
                  </div>
                </section>
              )}
              {step === 'setup' && (
                <section className="q">
                  <h3>What are you bringing?</h3>
                  <div className="chips">
                    {RIGS.map(r => <button key={r} type="button" aria-pressed={rig === r} onClick={() => { setRig(r); setTimeout(() => show(2), 180); }}>{r}</button>)}
                  </div>
                  <button className="wiz-back" type="button" onClick={() => show(0)}>Back</button>
                </section>
              )}
              {step === 'review' && (
                <section className="q">
                  <h3>All set?</h3>
                  <dl className="wiz-review">
                    {reviewRows.map(([k, val, target]) => <div key={k} onClick={() => show(target)}><dt>{k}</dt><dd>{val}</dd></div>)}
                  </dl>
                  <div className="wiz-row"><span>Vehicles <small>1 included, $10 each extra</small></span><Stepper value={vehicles} min={1} max={6} label="vehicles" onChange={setVehicles} /></div>
                  <div className="wiz-row"><span>People</span><Stepper value={heads} min={1} max={8} label="people" onChange={setHeads} /></div>
                  <button className="wiz-done" type="button" onClick={() => show(3)}>Continue</button>
                  <button className="wiz-back" type="button" onClick={() => show(allTents ? 0 : 1)}>Back</button>
                </section>
              )}
              {step === 'guest' && (
                <section className="q">
                  <h3>Who’s the booking for?</h3>
                  <input className="q-in" autoComplete="name" placeholder="Full name" value={guest.name} onChange={e => setGuest(g => ({ ...g, name: e.target.value }))} />
                  <input className="q-in" type="tel" autoComplete="tel" placeholder="Phone" value={guest.phone} onChange={e => setGuest(g => ({ ...g, phone: e.target.value }))} />
                  <input className="q-in" type="email" autoComplete="email" placeholder="Email" value={guest.email} onChange={e => setGuest(g => ({ ...g, email: e.target.value }))} />
                  <label className="q-file">
                    <span>{driverLicenseFile ? `✓ ${driverLicenseFile.name}` : 'Add a photo of your driver license'}</span>
                    <input type="file" accept="image/jpeg,image/png,image/webp" onChange={e => setDriverLicenseFile(e.target.files?.[0] || null)} />
                  </label>
                  <p className="q-help">Kept private with the reservation, used only to check you in.</p>
                  <button className="wiz-next" type="button" disabled={!guestReady} onClick={() => show(4)}>Next</button>
                  <button className="wiz-back" type="button" onClick={() => show(2)}>Back</button>
                </section>
              )}
              {step === 'rules' && (
                <section className="q">
                  <h3>Campground rules</h3>
                  <BookingAgreementPanel waiverAccepted={waiverAccepted} quietHoursAccepted={quietHoursAccepted} setWaiverAccepted={setWaiverAccepted} setQuietHoursAccepted={setQuietHoursAccepted} />
                  <button className="wiz-next" type="button" disabled={!(waiverAccepted && quietHoursAccepted)} onClick={() => show(5)}>Next</button>
                  <button className="wiz-back" type="button" onClick={() => show(3)}>Back</button>
                </section>
              )}
              {step === 'pay' && paymentSession && (
                <SquarePaymentForm
                  inline
                  session={paymentSession}
                  onPay={onPay}
                  onCancel={cancelPaymentSession}
                  onSuccess={paid => {
                    setPaymentSession(null);
                    setConfirmed({ ...paymentSession, booking: paid.booking, payment: paid.payment });
                    close();
                    onRefresh?.();
                  }}
                />
              )}
              {step === 'pay' && !paymentSession && (
                <section className="q">
                  <h3>Pay and reserve</h3>
                  <dl className="wiz-review">
                    {reviewRows.map(([k, val, target]) => <div key={k} onClick={() => show(target)}><dt>{k}</dt><dd>{val}</dd></div>)}
                    <div onClick={() => show(2)}><dt>Guests</dt><dd>{heads} {heads === 1 ? 'person' : 'people'} · {vehicleCount} vehicle{vehicleCount === 1 ? '' : 's'}</dd></div>
                    {squareQuote?.pricedBy === 'square' ? (
                      <>
                        {(squareQuote.taxes?.length ? squareQuote.taxes : [{ name: 'Tax', amountCents: squareQuote.taxCents }]).map(tax => <div key={tax.squareTaxId || tax.name}><dt>{tax.name}</dt><dd>{moneyExact(tax.amountCents)}</dd></div>)}
                        <div><dt>Total</dt><dd><strong>{moneyExact(squareQuote.totalCents)}</strong></dd></div>
                      </>
                    ) : <div><dt>{squareQuote || quoteError ? 'Before tax' : 'Total'}</dt><dd>{squareQuote || quoteError ? moneyExact(squareQuote?.totalCents || totalCents) : 'Calculating…'}</dd></div>}
                  </dl>
                  {error && <p className="q-help" style={{ color: 'var(--oxide)' }}>{error}</p>}
                  <button className="wiz-done" type="button" disabled={busy} onClick={confirm}>{busy ? (licenseStatus || 'Preparing payment…') : 'Pay with card →'}</button>
                  <p className="q-help">Full refund 30+ days out · 50% at 14–30 days · none within 14 days. Change or cancel any time under Manage your booking.</p>
                  <button className="wiz-back" type="button" onClick={() => show(4)}>Back</button>
                </section>
              )}
            </div>
          )}

          {view === 'manage' && (
            <ManageFlow
              sites={sites}
              address={address}
              phone={phone}
              switchTarget={switchTarget}
              onClose={close}
              onChanged={() => { onRefresh?.(); setSwitchTarget(null); }}
              onSwitchSite={() => { setSwitching(true); setView('idle'); }}
            />
          )}
        </div>
      </div>

      {fuelPrices.length > 0 && <div className="pumps">
        {fuelPrices.slice(0, 2).map(p => (
          <div key={p.type || p.label}>
            <div className="grade">{p.label}</div>
            <div className="price">{p.price.toFixed(2)}<small>/GAL</small></div>
            <div className="note">Live price from the store feed.</div>
          </div>
        ))}
      </div>}

      {confirmed && (
        <div className="modal-bg" onClick={() => setConfirmed(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <button className="x" onClick={() => setConfirmed(null)}>Close ✕</button>
            <h3>Booking <em>confirmed.</em></h3>
            <p>You’re paid up and {formatSiteList(confirmed.sites || [confirmed.site])} is yours.</p>
            <div className="receipt">
              <div className="r"><span className="l">Guest</span><span>{confirmed.guest.name}</span></div>
              <div className="r"><span className="l">Arrive</span><span>{longDay(confirmed.arr)}</span></div>
              <div className="r"><span className="l">Leave</span><span>{longDay(confirmed.dep)}</span></div>
              <div className="r"><span className="l">Total</span><span>{moneyExact(confirmed.payment?.amountCents || confirmed.hold?.quote?.totalCents || 0)}</span></div>
            </div>
            <div className="conf">Conf. {confirmed.bookingCode}</div>
            <a className="modal-call" href="#manage" style={{ display: 'block', marginTop: 8 }} onClick={() => setConfirmed(null)}>Manage or change this booking →</a>
            {phone && <a className="modal-call" href={telHref(phone)}>Call with questions →</a>}
          </div>
        </div>
      )}
    </section>
  );
};

// ─── Events ──────────────────────────────────────────────────────────────
const Events = ({ events = EVENTS }) => {
  if (!events.length) return null;
  return (
  <section className="section reveal" id="events">
    <div className="head">
      <h2>Around the <em>fire.</em></h2>
      <p>The lot gets quieter after dark, mostly. Once or twice a month we make it less so. Bring a chair.</p>
    </div>
    <div className="events">
      {events.map((e, i) => (
        <div className="row" key={i}>
          <div className="date">{e.d}<small>{e.m}  ·  {e.day}</small></div>
          <div>
            <div className="title">{e.t}</div>
            <div className="meta">{e.meta}</div>
          </div>
          <button className="rsvp">RSVP →</button>
        </div>
      ))}
    </div>
  </section>
  );
};

// ─── Instagram ───────────────────────────────────────────────────────────
const IG_GLYPH = <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5.5" fill="none" stroke="currentColor" strokeWidth="2" /><circle cx="12" cy="12" r="4.2" fill="none" stroke="currentColor" strokeWidth="2" /><circle cx="17.4" cy="6.6" r="1.3" fill="currentColor" /></svg>;
const Instagram = ({ settings = {}, loaded = true }) => {
  const rowRef = useRef(null);
  const [edges, setEdges] = useState({ start: true, end: false });
  const handle = settings.instagramHandle || 'midwaygrocer';
  const profileUrl = settings.instagramUrl || `https://www.instagram.com/${handle}/`;
  const feed = buildInstagramPosts(settings);
  const [broken, setBroken] = useState(() => new Set());
  // Real posts only. While the feed loads the row shows empty skeleton cards, never stock photos.
  const posts = feed.filter(p => !broken.has(p.image));
  const sync = () => {
    const row = rowRef.current;
    if (row) setEdges({ start: row.scrollLeft < 8, end: row.scrollLeft + row.clientWidth > row.scrollWidth - 8 });
  };
  useEffect(() => { sync(); }, [posts.length]);
  const scrollBy = dir => {
    const row = rowRef.current;
    const card = row?.querySelector('.instagram-card');
    row?.scrollBy({ left: dir * ((card ? card.getBoundingClientRect().width : 260) + 14), behavior: 'smooth' });
  };
  if (loaded && !posts.length) return null;
  return (
    <section className="section reveal instagram-section" id="instagram">
      <div className="instagram-head">
        <a className="ig-profile" href={profileUrl} target="_blank" rel="noopener">
          <span className="ig-ring"><span className="ig-avatar"><img src="/assets/midway-logo.png" alt="" /></span></span>
          <span className="ig-id"><span className="ig-handle">{handle} <span className="ig-glyph">{IG_GLYPH}</span></span><span className="ig-sub">Gas &amp; Grocery · Plain, WA</span></span>
          <span className="ig-follow">Follow</span>
        </a>
      </div>
      <div className="ig-scroll-wrap">
        <div className="instagram-gallery" aria-label="Midway Instagram gallery" ref={rowRef} onScroll={sync}>
          {!loaded && [0, 1, 2, 3].map(i => <span className="instagram-card skel-card" key={`skel-${i}`} aria-hidden="true" />)}
          {posts.map((post, index) => (
            <a className="instagram-card" key={`${post.href}-${index}`} href={post.href || profileUrl} target="_blank" rel="noreferrer">
              <img src={post.image} alt={post.caption || 'Midway on Instagram'} loading="lazy" onError={() => setBroken(b => new Set(b).add(post.image))} />
            </a>
          ))}
        </div>
        <div className="ig-arrows">
          <button type="button" aria-label="Previous posts" disabled={edges.start} onClick={() => scrollBy(-1)}>‹</button>
          <button type="button" aria-label="More posts" disabled={edges.end} onClick={() => scrollBy(1)}>›</button>
        </div>
      </div>
    </section>
  );
};

function buildInstagramPosts(settings = {}) {
  return Array.isArray(settings.instagramFeed)
    ? settings.instagramFeed.filter(post => post?.image && post?.permalink).slice(0, 12).map((post, index) => ({
        title: post.title || `Midway post ${String(index + 1).padStart(2, '0')}`,
        caption: post.caption || instagramPostCaption(post.permalink),
        image: post.image,
        href: post.permalink,
        label: post.mediaType === 'VIDEO' ? 'Reel' : 'Post',
      }))
    : [];
}


function instagramPostCaption(postUrl = '') {
  const cleaned = String(postUrl).replace(/^https?:\/\/(www\.)?instagram\.com\//, '').replace(/\/$/, '');
  return cleaned ? `The latest Midway update from ${cleaned}.` : 'The latest Midway update from Instagram.';
}

const staticHookupById = Object.fromEntries(STATIC_RV_SITES.map(s => [s.id, s.hookup]));

function normalizeBootstrap(data = {}) {
  const settings = data.settings || {};
  const sections = Array.isArray(settings.sections)
    ? settings.sections
    : Array.isArray(data.sections)
      ? data.sections
      : FALLBACK_SETTINGS.sections;
  const hasHours = Array.isArray(data.hours) && data.hours.length > 0;
  return {
    ...data,
    rvSites: Array.isArray(data.rvSites)
      // Hookup type is a fixed, physical attribute. rv-map-data.js is the SINGLE
      // SOURCE OF TRUTH for it — the static value always wins so the API/DB can
      // never repaint the map with a blank or stale hookup (it kept shipping '').
      ? data.rvSites.map(s => ({ ...s, hookup: staticHookupById[s.id] || s.hookup || 'full' }))
      : emptyBootstrap.rvSites,
    settings: {
      ...FALLBACK_SETTINGS,
      ...settings,
      instagramFeed: Array.isArray(settings.instagramFeed) ? settings.instagramFeed : [],
      sections,
    },
    hours: hasHours ? data.hours : FALLBACK_HOURS,
    featureFlags: {
      ...emptyBootstrap.featureFlags,
      ...(data.featureFlags || {}),
      instagram: data.featureFlags?.instagram !== false,
    },
  };
}

// ─── Announcement banner ───────────────────────────────────────────────────
const Announcement = ({ announcement }) => {
  const ref = useRef(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const sync = () => document.documentElement.style.setProperty('--announcement-h', `${node.offsetHeight}px`);
    sync();
    document.body.classList.add('has-announcement');
    window.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('resize', sync);
      document.body.classList.remove('has-announcement');
    };
  }, [announcement.text]);
  return (
    <div ref={ref} className={`announcement tone-${announcement.tone || 'info'}`} role="status">
      <span>{announcement.text}</span>
      {announcement.linkUrl && (
        <a href={announcement.linkUrl}>{announcement.linkLabel || 'Details'} →</a>
      )}
    </div>
  );
};

// ─── Live cam ──────────────────────────────────────────────────────────────
const youtubeEmbed = (url = '') => {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith('/embed/')) return url;
    const id = parsed.hostname === 'youtu.be'
      ? parsed.pathname.slice(1)
      : parsed.pathname.startsWith('/live/') ? parsed.pathname.split('/')[2] : parsed.searchParams.get('v');
    return id ? `https://www.youtube.com/embed/${id}?autoplay=1&mute=1&playsinline=1` : url;
  } catch {
    return url;
  }
};

const HlsPlayer = ({ src, title }) => {
  const ref = useRef(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return undefined;
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
      return undefined;
    }
    let hls = null;
    let cancelled = false;
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js';
    script.async = true;
    script.onload = () => {
      if (cancelled || !window.Hls?.isSupported()) return;
      hls = new window.Hls({ lowLatencyMode: true });
      hls.loadSource(src);
      hls.attachMedia(video);
    };
    document.head.appendChild(script);
    return () => { cancelled = true; hls?.destroy(); };
  }, [src]);
  return <video ref={ref} title={title} autoPlay muted playsInline controls />;
};

const SnapshotCam = ({ src, title }) => {
  const [frame, setFrame] = useState(() => ({ url: `${src}${src.includes('?') ? '&' : '?'}t=${nowMs()}`, at: nowMs() }));
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  const refresh = () => {
    setBusy(true);
    const next = new Image();
    const url = `${src}${src.includes('?') ? '&' : '?'}t=${Date.now()}`;
    next.onload = () => { setFrame({ url, at: Date.now() }); setBusy(false); };
    next.onerror = () => setBusy(false);
    next.src = url;
  };
  useEffect(() => {
    // A picture from the pre-built page is old: fetch a fresh one straight away.
    if (Date.now() - frame.at > 60000) refresh();
    const label = setInterval(() => tick(n => n + 1), 30000);
    const auto = setInterval(() => { if (!document.hidden) refresh(); }, 60000);
    return () => { clearInterval(label); clearInterval(auto); };
  }, [src]);
  // Full screen: an overlay that works on every phone (iOS can't full-screen an image),
  // plus the browser's own full screen where it exists. Refreshes every 30s while open.
  const [full, setFull] = useState(false);
  const fullRef = useRef(null);
  useEffect(() => {
    if (!full) return undefined;
    const node = fullRef.current;
    node?.requestFullscreen?.().catch(() => {});
    const onKey = (e) => { if (e.key === 'Escape') setFull(false); };
    const onExit = () => { if (!document.fullscreenElement) setFull(false); };
    const fast = setInterval(() => { if (!document.hidden) refresh(); }, 30000);
    document.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onExit);
    document.body.style.overflow = 'hidden';
    return () => {
      clearInterval(fast);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onExit);
      document.body.style.overflow = '';
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    };
  }, [full]);
  const mins = Math.round((nowMs() - frame.at) / 60000);
  const time = new Date(frame.at).toLocaleTimeString(LOCALE(), inStoreTz({ hour: 'numeric', minute: '2-digit' }));
  return (
    <>
      <button type="button" className="live-cam live-cam-btn" onClick={() => setFull(true)} aria-label="Show the camera full screen">
        <img src={frame.url} alt={`${title} — latest camera photo`} />
        <span className="cam-full-hint" aria-hidden="true">⤢ Full screen</span>
      </button>
      {full && (
        <div className="cam-full" ref={fullRef} role="dialog" aria-modal="true" aria-label={`${title}, full screen`} onClick={() => setFull(false)}>
          <img src={frame.url} alt={`${title} — latest camera photo`} />
          <div className="cam-full-bar" onClick={e => e.stopPropagation()}>
            <span>{mins < 1 ? `Webcam updated just now (${time})` : `Webcam updated ${mins} min ago (${time})`}</span>
            <button type="button" onClick={refresh} disabled={busy}>{busy ? 'Refreshing…' : '↻ Refresh'}</button>
            <button type="button" onClick={() => setFull(false)} aria-label="Close full screen">✕ Close</button>
          </div>
        </div>
      )}
      <div className="cam-meta" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginTop: 12 }}>
        <p className="cam-note" style={{ margin: 0 }}><span className="cam-updated" style={{ opacity: 0.75 }}>{mins < 1 ? `Webcam updated just now (${time})` : `Webcam updated ${mins} min ago (${time})`}</span></p>
        <button type="button" className="cam-refresh" disabled={busy} onClick={refresh} style={{ minHeight: 44, padding: '0 18px', borderRadius: 999, border: '1px solid var(--rule-2)', background: 'transparent', color: 'var(--ink)', font: '600 13px/1 var(--sans)', cursor: 'pointer' }}>{busy ? 'Refreshing…' : '↻ Refresh camera'}</button>
      </div>
    </>
  );
};

const LiveCam = ({ cam, hours = [], specialHours = [] }) => {
  const [visible, setVisible] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || !('IntersectionObserver' in window)) { setVisible(true); return undefined; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: '200px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const offline = cam.onlyDuringOpenHours && !isOpenNow(todayHour(hours, specialHours));
  const title = cam.title || 'Live from Midway';
  let player = null;
  if (offline) player = <div className="cam-offline">{cam.offlineMessage || 'The camera is offline right now.'}</div>;
  else if (!visible) player = <div className="cam-offline">Loading the live view…</div>;
  else if (cam.provider === 'hls') player = <HlsPlayer src={cam.url} title={title} />;
  else if (cam.provider === 'snapshot') player = <SnapshotCam src={cam.url.replace(/^\/api(?=\/)/, API_ROOT)} title={title} />;
  else player = (
    <iframe
      title={title}
      src={cam.provider === 'youtube' ? youtubeEmbed(cam.url) : cam.url}
      allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
      allowFullScreen
      loading="lazy"
      referrerPolicy="strict-origin-when-cross-origin"
    />
  );
  return (
    <section className="section" id="live" ref={ref}>
      <div className="head">
        <h2>Live from <em>Midway.</em></h2>
      </div>
      {cam.provider === 'snapshot' && !offline && visible ? player : <div className="live-cam">{player}</div>}
    </section>
  );
};

// ─── Gallery ───────────────────────────────────────────────────────────────
const Gallery = ({ photos = [] }) => (
  <section className="section" id="gallery">
    <div className="head">
      <h2>Around <em>Midway.</em></h2>
    </div>
    <div className="gallery-grid">
      {photos.map(photo => (
        <figure key={photo.url}>
          <img src={photo.url} alt={photo.alt || 'Midway Gas & Grocery'} loading="lazy" />
        </figure>
      ))}
    </div>
  </section>
);

// ─── Find us ─────────────────────────────────────────────────────────────
const Find = ({ phone = '', address = '', hours = [], specialHours = [], fuel = null, hoursUpdatedAt = null }) => {
  const rows = normalizedHours(hours);
  const mapSrc = address ? mapEmbedHref(address) : '';
  // The embedded map swallows scrolling, so with a mouse it only takes over once it is clicked.
  const [mapOn, setMapOn] = useState(false);
  return (
    <section className="section" id="find" style={{ background: 'var(--paper)' }}>
      <div className="head">
        <h2>Find <em>us.</em></h2>
      </div>
      <div className="find">
        <div className={`map${mapOn ? ' is-on' : ''}`} onClick={() => setMapOn(true)} onMouseLeave={() => setMapOn(false)}>
          <iframe title="Map to Midway Gas & Grocery" src={mapSrc} loading="eager" allowFullScreen referrerPolicy="no-referrer-when-downgrade" />
        </div>
        <div className="hours">
          {rows.length > 0 && <div className="eyebrow" style={{ marginBottom: 16 }}>Hours</div>}
          {rows.map(row => (
            <div className="h-row" key={row.day}>
              <span>{DAY_LABELS[row.day] || row.day}</span>
              <span className="t">{hourLabel(row)}</span>
            </div>
          ))}
          {specialHours.length > 0 && <div className="eyebrow" style={{ margin: '24px 0 12px' }}>Holiday hours</div>}
          {specialHours.map(row => (
            <div className="h-row special" key={row.date}>
              <span>{specialDateLabel(row.date)}{row.note ? ` · ${row.note}` : ''}</span>
              <span className="t">{hourLabel(row)}</span>
            </div>
          ))}
          <div className="h-row">
            <span>{fuelPhrase(fuel)} · pay at pump</span>
            <span className="t" style={{ color: 'var(--oxide)' }}>{fuel?.open24h === false ? 'Store hours' : '24/7'}</span>
          </div>
          {hoursUpdatedAt && <div className="hours-updated" style={{ marginTop: 14, fontSize: 12, color: 'var(--ink-2)', opacity: 0.75 }}>Hours last updated {updatedLabel(hoursUpdatedAt)}</div>}
          <div style={{ marginTop: 32, display:'grid', gap: 10 }}>
            <div className="eyebrow">Contact</div>
            {phone && <div style={{ fontFamily:'var(--serif)', fontSize: 26 }}>{phone}</div>}
            {address && <div style={{ fontFamily:'var(--mono)', fontSize: 12 }}>{address}</div>}
          </div>
        </div>
      </div>
    </section>
  );
};

// ─── Footer ──────────────────────────────────────────────────────────────
const Foot = ({ visible = {}, phone = '', address = '', instagramUrl = '' }) => (
  <footer className="foot">
    <img src="/assets/midway-logo.png" alt="Midway" className="wm" />
    <div className="foot-cols">
      <div>
        <h4>The Store</h4>
        <a href="#today">Hours &amp; status</a>
        {visible.coffee && <a href="#coffee">Coffee</a>}
        {visible.products && <a href="#order">Pantry &amp; order ahead</a>}
        {visible.rvBooking && <a href="#stay">Book Site</a>}
        {visible.rvBooking && <a href="#manage">Manage booking</a>}
      </div>
      <div>
        <h4>Visit</h4>
        {visible.events && <a href="#events">Events</a>}
        <a href="#find">Find Us</a>
        <a href="/webcam">Live webcam</a>
        <a href="/lake-wenatchee">Lake Wenatchee supplies</a>
        <a href="/rv-park">RV park</a>
        <a href="/tent-camping">Tent camping</a>
        {address && <a href={directionsHref(address)} target="_blank" rel="noreferrer">Directions</a>}
      </div>
      <div>
        <h4>Reach Us</h4>
        {phone && <a href={telHref(phone)}>{phone}</a>}
        {address && <p>{address}</p>}
      </div>
      <div>
        <h4>Local stop</h4>
        <p>Unleaded, Non-Eth 91 and diesel fuel 24/7, espresso, bait, tackle, ice, firewood, groceries, RV sites, and tent areas in Plain, Washington.</p>
        <a href="/admin.html" className="footer-admin-link">Admin login</a>
      </div>
    </div>
    <div className="foot-bot">
      <div>© Midway Gas &amp; Grocery  ·  Plain, WA</div>
      <div>Built slow, in Plain.</div>
    </div>
  </footer>
);

// ─── App ─────────────────────────────────────────────────────────────────
const App = ({ initialBootstrap = null } = {}) => {
  const [bootstrap, setBootstrap] = useState(() => (initialBootstrap ? normalizeBootstrap(initialBootstrap) : emptyBootstrap));
  const [availabilityIds, setAvailabilityIds] = useState(null);
  // After taking over the pre-built page, switch from the build's clock to the live one.
  const [, setClockTick] = useState(0);
  useEffect(() => { if (clock.frozen != null) { clock.frozen = null; setClockTick(n => n + 1); } }, []);
  const sites = useMemo(() => {
    const ids = availabilityIds ? new Set(availabilityIds) : null;
    return (bootstrap.rvSites || []).map(site => toMapSite(site, ids));
  }, [bootstrap.rvSites, availabilityIds]);

  const loadBootstrap = async (range = {}) => {
    try {
      const query = range.startDate && range.endDate
        ? `?startDate=${encodeURIComponent(range.startDate)}&endDate=${encodeURIComponent(range.endDate)}`
        : '';
      const data = await api(`/public/bootstrap${query}`);
      setBootstrap(normalizeBootstrap(data));
      if (range.startDate && range.endDate) setAvailabilityIds(data.rvAvailability || []);
    } catch (err) {
      console.warn('[Midway] Public bootstrap unavailable.', err);
    }
  };

  useEffect(() => {
    loadBootstrap();
  }, []);

  const startCheckout = async (payload) => api('/bookings/checkout', {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      customerSessionId: getCustomerSessionId(),
    }),
  });

  const uploadDriverLicense = async (bookingCode, file) => api(`/bookings/${encodeURIComponent(bookingCode)}/driver-license`, {
    method: 'POST',
    body: JSON.stringify({
      fileName: file.name,
      contentType: file.type,
      dataUrl: await fileToDataUrl(file),
    }),
  });

  const payBooking = async (payload) => api('/bookings/pay', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

  const releaseHold = async (holdId) => api(`/bookings/holds/${encodeURIComponent(holdId)}/release`, {
    method: 'POST',
    body: JSON.stringify({
      customerSessionId: getCustomerSessionId(),
    }),
  });

  const orderCheckout = async (payload) => api('/orders/checkout', { method: 'POST', body: JSON.stringify(payload) });
  const orderPay = async (payload) => api('/orders/pay', { method: 'POST', body: JSON.stringify(payload) });

  useReveal();
  useSectionPager();
  useHoursStructuredData(bootstrap);

  // Until the real data arrives nothing shows stand-in values: the parts that depend on it wait (skeletons).
  const loaded = bootstrap.source !== 'static-fallback';
  const visibleSections = {
    coffee: !!(bootstrap.featureFlags?.coffee && Object.keys(bootstrap.coffeeMenu || {}).length),
    products: !!(bootstrap.featureFlags?.products && (bootstrap.products || []).length),
    rvBooking: !!bootstrap.featureFlags?.rvBooking,
    events: !!(bootstrap.featureFlags?.events && (bootstrap.events || []).length),
    instagram: !!bootstrap.featureFlags?.instagram,
    gallery: (bootstrap.gallery || []).length > 0,
    liveCam: !!bootstrap.liveCam?.url,
  };
  return (
    <>
      {bootstrap.announcement && <Announcement announcement={bootstrap.announcement} />}
      <Nav visible={visibleSections} phone={bootstrap.settings?.phone} address={bootstrap.settings?.address} openSites={loaded ? sites.filter(s => !s.taken).length : 0} totalSites={loaded ? sites.length : 0} />
      <Hero flags={bootstrap.featureFlags} heroImage={bootstrap.media?.hero || null} copy={bootstrap.copy || {}} />
      <div className="today-screen">
        <TodayCards sites={sites} bootstrap={bootstrap} loaded={loaded} />
        <Marquee />
      </div>
      {visibleSections.instagram && <Instagram settings={bootstrap.settings || {}} loaded={loaded} />}
      {visibleSections.products && <OrderAhead products={bootstrap.products || []} onCheckout={orderCheckout} onPay={orderPay} />}
      {visibleSections.coffee && <Coffee menu={bootstrap.coffeeMenu || COFFEE} />}
      {visibleSections.rvBooking && (
        <Stay
          sites={sites}
          fuelPrices={bootstrap.fuelPrices || []}
          phone={bootstrap.settings?.phone}
          address={bootstrap.settings?.address}
          onRefresh={() => loadBootstrap()}
          onCheckout={startCheckout}
          onDriverLicenseUpload={uploadDriverLicense}
          onPay={payBooking}
          onReleaseHold={releaseHold}
          onDateRangeChange={(startDate, endDate) => loadBootstrap({ startDate, endDate })}
        />
      )}
      {visibleSections.events && <Events events={bootstrap.events || []} />}
      {visibleSections.liveCam && <LiveCam cam={bootstrap.liveCam} hours={bootstrap.hours || []} specialHours={bootstrap.specialHours || []} />}
      {visibleSections.gallery && <Gallery photos={bootstrap.gallery} />}
      <Find phone={bootstrap.settings?.phone} address={bootstrap.settings?.address} hours={bootstrap.hours || []} specialHours={bootstrap.specialHours || []} fuel={bootstrap.fuel || null} hoursUpdatedAt={bootstrap.hoursUpdatedAt || null} />
      <Foot
        phone={bootstrap.settings?.phone}
        address={bootstrap.settings?.address}
        instagramUrl={bootstrap.settings?.instagramUrl}
        visible={visibleSections}
      />
    </>
  );
};

// ─── Section scrolling ────────────────────────────────────────────────────
// One screen per scroll, and the page always follows your hand.
// Computer: the page moves with the wheel or trackpad as you scroll. When you stop between two
// sections it glides to the one you were heading for. One swipe goes at most one section, and a
// section taller than the screen scrolls freely until you reach its end.
// Phone: the browser's own snapping (CSS, scroll-snap); this script only moves for links.
// Reduced motion: plain browser scrolling.
// The rules for where to stop are in lib/section-scroll.js.
const SCREEN_SELECTOR = '#root > header, #root > section, #root > .today-screen, #root > footer';
const NEW_SWIPE_MS = 150; // a pause this long ends a swipe
// True when something under the pointer (the booking panel, a list) can still scroll in that direction.
const innerCanScroll = (target, dy) => {
  for (let el = target instanceof Element ? target : null; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (el.matches?.('textarea, select')) return true;
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1) {
      if (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0) return true;
    }
  }
  return false;
};

const useSectionPager = () => {
  useEffect(() => {
    const html = document.documentElement;
    html.classList.add('snap-home');
    // The hero shrinks by the Today block's height so both fit one desktop screen.
    const today = document.querySelector('.today-screen');
    const sizeToday = () => { if (today) html.style.setProperty('--today-h', `${today.offsetHeight}px`); };
    const resize = 'ResizeObserver' in window ? new ResizeObserver(sizeToday) : null;
    if (today) { sizeToday(); resize?.observe(today); }

    const matches = query => !!window.matchMedia?.(query).matches;
    const plainScroll = () => matches('(prefers-reduced-motion: reduce)') || !matches('(pointer: fine)') || (window.visualViewport?.scale || 1) > 1.01;
    // An open menu, a pop-up or the full-screen camera keeps its own scroll.
    const blocked = () => document.body.style.overflow === 'hidden' || document.querySelector('.mmenu.open, .modal-bg, .cam-full');
    const maxY = () => html.scrollHeight - window.innerHeight;
    // Layout position, ignoring the fade-in animation that shifts a section the first time it shows.
    const topOf = el => { let y = 0; for (let n = el; n; n = n.offsetParent) y += n.offsetTop; return y; };
    const readStops = () => buildStops(
      [...document.querySelectorAll(SCREEN_SELECTOR)]
        .filter(el => el.offsetHeight > 0 && getComputedStyle(el).scrollSnapAlign !== 'none')
        .map(el => ({ top: topOf(el), height: el.offsetHeight })),
      window.innerHeight, maxY());

    // ---- One loop moves the page: it eases toward `want`, which any new input can change at once.
    let raf = 0, last = 0, pos = 0, want = 0, tau = 60;
    const stop = () => { cancelAnimationFrame(raf); raf = 0; html.style.scrollSnapType = ''; };
    const put = y => window.scrollTo({ top: y, behavior: 'instant' });
    const frame = now => {
      // Something else moved the page (scrollbar, focus, find in page): let it.
      if (Math.abs(window.scrollY - pos) > 3) { stop(); return; }
      const dt = Math.min(50, Math.max(1, now - last));
      last = now;
      pos += (want - pos) * (1 - Math.exp(-dt / tau));
      if (Math.abs(want - pos) < 0.5) { put(want); stop(); return; }
      put(pos);
      raf = requestAnimationFrame(frame);
    };
    const moveTo = (y, speed) => {
      want = Math.max(0, Math.min(y, maxY()));
      tau = speed;
      if (raf) return;
      pos = window.scrollY;
      if (Math.abs(want - pos) < 0.5) return;
      html.style.scrollSnapType = 'none'; // snapping would jump each frame to a section edge
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };
    const settleTo = y => moveTo(y, 105);

    // ---- Wheel and trackpad.
    let lastEvent = 0, dir = 0, limit = 0, inner = false, settleTimer = 0;
    let held = false, low = 0, lowAt = 0; // at the limit, waiting out the swipe's fading tail
    const settle = () => {
      if (blocked()) return;
      const target = settleTarget(readStops(), raf ? want : window.scrollY, dir);
      if (target != null) settleTo(target);
    };
    const onWheel = e => {
      if (e.ctrlKey || e.metaKey || plainScroll() || blocked()) return; // pinch / ⌘-scroll zooms the map
      const now = e.timeStamp; // when the hand moved, even if a busy page hears of it late
      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? window.innerHeight : 1;
      const dy = e.deltaY * unit;
      const abs = Math.abs(dy);
      const sign = Math.sign(dy);
      if (!sign || abs < Math.abs(e.deltaX * unit)) return; // sideways
      // A fading tail can stutter on a slow computer; that is still the same swipe.
      const pause = held && abs < low ? NEW_SWIPE_MS * 3 : NEW_SWIPE_MS;
      let fresh = now - lastEvent >= pause || sign !== dir;
      lastEvent = now;
      if (held && !fresh) {
        // A tail only fades. Growing again, or holding steady, is a hand still scrolling.
        if (abs < low) { low = abs; lowAt = now; }
        fresh = abs > low * 1.5 + 4 || (abs > 4 && now - lowAt > 120);
      }
      if (fresh) inner = innerCanScroll(e.target, dy);
      if (inner) { dir = sign; return; }
      e.preventDefault();
      if (fresh) {
        if (raf && sign !== dir) want = pos; // turning round: start from what is on screen
        dir = sign;
        held = false;
        limit = gestureLimit(readStops(), raf ? want : window.scrollY, dir);
      }
      if (held) return;
      const from = raf ? want : window.scrollY;
      const to = dir > 0 ? Math.min(from + dy, limit) : Math.max(from + dy, limit);
      clearTimeout(settleTimer);
      if (Math.abs(to - limit) < 1) { held = true; low = abs; lowAt = now; }
      else settleTimer = window.setTimeout(settle, NEW_SWIPE_MS);
      moveTo(to, abs >= 50 ? 80 : 30); // smooth out wheel notches, stay tight to a trackpad
    };

    // ---- Keys: one press = one section (held keys don't race ahead).
    const onKey = e => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || plainScroll() || blocked()) return;
      if (e.target.closest?.('input, textarea, select, button, [contenteditable="true"], .siteplan, .book-form')) return;
      const way = ['ArrowDown', 'PageDown'].includes(e.key) || (e.key === ' ' && !e.shiftKey) ? 1
        : ['ArrowUp', 'PageUp'].includes(e.key) || (e.key === ' ' && e.shiftKey) ? -1 : 0;
      if (!way) return;
      e.preventDefault();
      if (e.repeat && raf) return;
      clearTimeout(settleTimer);
      settleTo(pageTarget(readStops(), raf ? want : window.scrollY, way, window.innerHeight));
    };

    // ---- Links to a section (Book Site, the nav, the menu) use the same move.
    const onClick = e => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target.closest?.('a[href^="#"]');
      if (!a) return;
      const id = a.getAttribute('href').slice(1);
      const target = id ? document.getElementById(id) : null;
      if (!target && id !== 'top') return;
      e.preventDefault();
      history.replaceState(null, '', `#${id}`);
      clearTimeout(settleTimer);
      // Let the menu finish closing (it unlocks the page) before measuring.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const to = target ? topOf(target) : 0;
        if (matches('(prefers-reduced-motion: reduce)')) put(to); else settleTo(to);
      }));
    };
    // Pressing or touching the page takes over from a move in progress.
    const onGrab = () => { if (raf) stop(); clearTimeout(settleTimer); };

    // ---- Resizing the window keeps the section you were on.
    let resting = null, restTimer = 0, resizing = 0;
    const sections = () => [...document.querySelectorAll(SCREEN_SELECTOR)].filter(el => getComputedStyle(el).scrollSnapAlign !== 'none');
    const onScroll = () => {
      clearTimeout(restTimer);
      restTimer = window.setTimeout(() => {
        if (!resizing) resting = sections().find(el => Math.abs(el.getBoundingClientRect().top) < 3) || null;
      }, 120);
    };
    const onResize = () => {
      if (plainScroll()) return;
      clearTimeout(resizing);
      if (resting) { stop(); put(topOf(resting)); }
      resizing = window.setTimeout(() => { resizing = 0; onScroll(); }, 200);
    };

    window.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    window.addEventListener('pointerdown', onGrab, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    onScroll();
    return () => {
      stop();
      [settleTimer, restTimer, resizing].forEach(clearTimeout);
      resize?.disconnect();
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick);
      window.removeEventListener('pointerdown', onGrab);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      html.classList.remove('snap-home');
    };
  }, []);
};

// Keeps Google's structured data in step with the live hours (Google renders
// JS when indexing), so search shows the same hours as the page.
function useHoursStructuredData(bootstrap) {
  useEffect(() => {
    const to24 = label => {
      const minutes = clockMinutes(label);
      return minutes == null ? null : `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    };
    const dayName = day => day.charAt(0).toUpperCase() + day.slice(1);
    const weekly = normalizedHours(bootstrap.hours || [])
      .filter(row => !row.closed && to24(row.open) && to24(row.close))
      .map(row => ({ '@type': 'OpeningHoursSpecification', dayOfWeek: `https://schema.org/${dayName(row.day)}`, opens: to24(row.open), closes: to24(row.close) }));
    const special = (bootstrap.specialHours || []).map(row => (row.closed
      ? { '@type': 'OpeningHoursSpecification', validFrom: row.date, validThrough: row.date, opens: '00:00', closes: '00:00' }
      : { '@type': 'OpeningHoursSpecification', validFrom: row.date, validThrough: row.date, opens: to24(row.open), closes: to24(row.close) }));
    if (!weekly.length) return undefined;
    const fuelTypes = bootstrap.fuel?.types?.length ? bootstrap.fuel.types : ['unleaded', 'diesel'];
    const data = {
      '@context': 'https://schema.org',
      '@type': 'GasStation',
      '@id': 'https://www.midwayplain.com/#business',
      openingHoursSpecification: [...weekly, ...special],
      amenityFeature: fuelTypes.map(type => ({ '@type': 'LocationFeatureSpecification', name: `${FUEL_LABELS[type] || type} fuel`, value: true })),
    };
    const script = document.createElement('script');
    script.type = 'application/ld+json';
    script.dataset.midway = 'hours';
    script.textContent = JSON.stringify(data);
    document.querySelector('script[data-midway="hours"]')?.remove();
    document.head.appendChild(script);
    return () => script.remove();
  }, [bootstrap.hours, bootstrap.specialHours, bootstrap.fuel]);
}

function getCustomerSessionId() {
  const key = 'midway_customer_session_id';
  let id = localStorage.getItem(key);
  if (!id) {
    id = (crypto.randomUUID && crypto.randomUUID()) || `browser-${Date.now()}`;
    localStorage.setItem(key, id);
  }
  return id;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the driver license image.'));
    reader.readAsDataURL(file);
  });
}

export { App, freezeClock };

// In the browser, mount the app. The build also imports this file in Node to
// pre-render the homepage HTML for crawlers; there it must not mount.
// The pre-rendered page also carries the data it was built from, so the first
// browser render matches the HTML already on screen (no flash of empty cards).
// Live data is still fetched right after mount.
function readPrerenderedBootstrap() {
  try {
    const el = document.getElementById('midway-bootstrap');
    return el ? JSON.parse(el.textContent) : null;
  } catch {
    return null;
  }
}

// When the page arrived pre-built, take over that HTML in place (hydrate) instead of
// replacing it, so a swipe or tap that starts before the code loads is never lost.
if (!globalThis.__MIDWAY_PRERENDER__) {
  const rootEl = document.getElementById('root');
  const pre = readPrerenderedBootstrap();
  if (pre?.data && rootEl.firstElementChild) {
    freezeClock(pre.builtAt);
    hydrateRoot(rootEl, <App initialBootstrap={pre.data} />, {
      onRecoverableError: (err) => { window.__midwayHydrationErrors = (window.__midwayHydrationErrors || 0) + 1; console.warn('hydration', err); },
    });
  } else {
    createRoot(rootEl).render(<App initialBootstrap={null} />);
  }
}
