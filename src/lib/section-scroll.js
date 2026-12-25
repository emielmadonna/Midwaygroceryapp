// Where the home page may rest, and where a scroll should end up. Pure functions; the
// browser wiring is useSectionPager in midway.jsx.
//
// Each section has a `top` (its start fills the screen) and an `end` (its last pixel is at the
// bottom of the screen). They are the same when it fits. Between them the page rests anywhere,
// so content that does not fit can always be reached.

// Overflow this small is section padding, not worth a stop of its own.
export const SLACK = 32;
// How far into the next section a scroll must go to carry on there; less goes back.
export const COMMIT = 40;

export function buildStops(sections, vh, max) {
  const limit = v => Math.max(0, Math.min(v, max));
  const stops = [];
  for (const { top, height } of sections) {
    const start = limit(top);
    const end = limit(Math.max(top, top + height - vh));
    const last = stops[stops.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else stops.push({ top: start, end });
  }
  return stops;
}

// Coming back up into a section: its end if it is tall, its start if it (almost) fits.
const landing = s => (s.end - s.top > SLACK ? s.end : s.top);

const indexAt = (stops, y) => {
  let i = 0;
  stops.forEach((s, k) => { if (s.top <= y + 1) i = k; });
  return i;
};

// Resting place after a scroll stops at y, or null when y is already a fine place to rest.
export function settleTarget(stops, y, dir) {
  if (!stops.length) return null;
  const here = stops[indexAt(stops, y)];
  const { end } = here;
  const next = stops[indexAt(stops, y) + 1];
  if (y <= end + 1 || !next) return null;
  const commit = Math.min(COMMIT, (next.top - end) / 2);
  if (dir > 0) return y - end >= commit ? next.top : landing(here);
  return next.top - y >= commit ? landing(here) : next.top;
}

// The furthest one swipe may go from y: the rest of a tall section first, then the next one.
export function gestureLimit(stops, y, dir) {
  if (!stops.length) return y;
  const i = indexAt(stops, y);
  const { top, end } = stops[i];
  if (dir > 0) {
    if (end - y > SLACK) return end;
    return stops[i + 1]?.top ?? end;
  }
  if (y > end + 1) return landing(stops[i]);
  if (y - top > SLACK) return top;
  return stops[i - 1] ? landing(stops[i - 1]) : top;
}

// One key press: a tall section goes by in screen-sized steps, then on to the next section.
export function pageTarget(stops, y, dir, vh) {
  const limit = gestureLimit(stops, y, dir);
  const i = indexAt(stops, y);
  const inside = dir > 0 ? limit === stops[i]?.end : limit === stops[i]?.top;
  if (!inside || Math.abs(limit - y) <= vh * 1.1) return limit;
  return y + dir * vh * 0.85;
}
