import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStops, gestureLimit, pageTarget, settleTarget } from '../src/lib/section-scroll.js';

// 800px screen: a section that fits, one 300px too tall, one that fits, a short footer.
const VH = 800;
const stops = buildStops([{ top: 0, height: 800 }, { top: 800, height: 1100 }, { top: 1900, height: 800 }, { top: 2700, height: 500 }], VH, 2400);

test('stops cover every section and never pass the end of the page', () => {
  assert.deepEqual(stops, [{ top: 0, end: 0 }, { top: 800, end: 1100 }, { top: 1900, end: 1900 }, { top: 2400, end: 2400 }]);
});

test('stopping between two sections always finishes the move', () => {
  assert.equal(settleTarget(stops, 100, 1), 800);
  assert.equal(settleTarget(stops, 20, 1), 0);
  assert.equal(settleTarget(stops, 1800, -1), 1100);
  for (let y = 0; y <= 2400; y += 7) for (const dir of [1, -1]) {
    const rest = settleTarget(stops, y, dir) ?? y;
    assert.ok(stops.some(s => rest >= s.top - 1 && rest <= s.end + 1), `rests between sections from ${y}`);
  }
});

test('a section taller than the screen can rest anywhere inside', () => {
  for (const y of [800, 850, 1000, 1100]) assert.equal(settleTarget(stops, y, 1), null);
});

test('one swipe shows the rest of a tall section before leaving it', () => {
  assert.equal(gestureLimit(stops, 0, 1), 800);
  assert.equal(gestureLimit(stops, 800, 1), 1100);
  assert.equal(gestureLimit(stops, 1100, 1), 1900);
  assert.equal(gestureLimit(stops, 1900, -1), 1100);
  assert.equal(gestureLimit(stops, 1100, -1), 800);
  assert.equal(gestureLimit(stops, 800, -1), 0);
});

test('a few pixels of overflow are not a stop of their own', () => {
  const s = buildStops([{ top: 0, height: 815 }, { top: 815, height: 800 }], VH, 815);
  assert.equal(gestureLimit(s, 0, 1), 815);
  assert.equal(gestureLimit(s, 815, -1), 0);
});

test('keys step through a very tall section one screen at a time', () => {
  const s = buildStops([{ top: 0, height: 3000 }, { top: 3000, height: 800 }], VH, 3000);
  assert.equal(pageTarget(s, 0, 1, VH), 680);
  assert.equal(pageTarget(s, 1500, 1, VH), 2200);
  assert.equal(pageTarget(s, 2200, 1, VH), 3000);
});
