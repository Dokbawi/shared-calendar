import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, daysBetween, isDate, today, watchToday, weekday } from '../../client/dates/index.mjs';

test('Seoul day and date-only arithmetic cross midnight, leap day, and year end', () => {
  assert.equal(today(Date.parse('2026-12-31T14:59:59.999Z')), '2026-12-31');
  assert.equal(today(Date.parse('2026-12-31T15:00:00Z')), '2027-01-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(addDays('2025-02-28', 1), '2025-03-01');
  assert.equal(daysBetween('2026-12-31', '2027-01-01'), 1);
  assert.equal(weekday('2027-01-01'), 5);
  assert.equal(isDate('2026-02-29'), false);
  assert.throws(() => addDays('2026-04-31', 1), RangeError);
});

test('Seoul date watch checks the midnight timer, wake events, and cleanup', () => {
  const page = new EventTarget();
  page.document = new EventTarget();
  let scheduled;
  let delay;
  let now = Date.parse('2026-12-31T14:59:59Z');
  page.setTimeout = (callback, wait) => {
    scheduled = callback;
    delay = wait;
    return callback;
  };
  page.clearTimeout = () => { scheduled = undefined; };
  const changes = [];
  const stop = watchToday((date) => changes.push(date), { page, clock: () => now });

  assert.equal(delay, 1000);
  now += 1000;
  scheduled();
  assert.equal(delay, 86_400_000);
  assert.deepEqual(changes, ['2027-01-01']);

  now = Date.parse('2027-01-03T07:00:00Z');
  page.document.dispatchEvent(new Event('visibilitychange'));
  page.dispatchEvent(new Event('pageshow'));
  assert.deepEqual(changes, ['2027-01-01', '2027-01-03']);

  now = Date.parse('2027-01-05T07:00:00Z');
  page.dispatchEvent(new Event('focus'));
  assert.deepEqual(changes, ['2027-01-01', '2027-01-03', '2027-01-05']);

  stop();
  assert.equal(scheduled, undefined);
  now += 86_400_000;
  page.dispatchEvent(new Event('focus'));
  assert.equal(changes.length, 3);
});