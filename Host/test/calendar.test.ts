import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextTime, startOf, untilOf } from '../src/extensions/automation/calendar.ts';

// In this machine's local time, as schedules run. 2026-11-18 is a Wednesday.
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();

test('times of day come in order, the next day after the last, and only on the days given', () => {
  const daily = { daily: ['20:00', '08:00'], everyMinutes: null, days: null, until: null };
  assert.equal(nextTime(daily, at(18, 9), 0), at(18, 20));
  assert.equal(nextTime(daily, at(18, 20), 0), at(19, 8), '刚好在那一刻的已经发过');
  assert.equal(nextTime({ ...daily, days: [1] }, at(18, 9), 0), at(23, 8), '只在周一');
  assert.equal(nextTime({ ...daily, until: untilOf('2026-11-18') }, at(18, 21), 0), null, '到那天为止');
});

test('an interval counts from its first time, skips what was missed, and keeps to its days', () => {
  const hourly = { daily: null, everyMinutes: 60, days: null, until: null };
  assert.equal(nextTime(hourly, at(18, 10, 30), at(18, 10)), at(18, 11));
  assert.equal(nextTime(hourly, at(18, 9), at(18, 10)), at(18, 10), '还没到第一次');
  assert.equal(nextTime({ ...hourly, days: [6, 7] }, at(18, 10, 30), at(18, 10)), at(21, 0), '只在周末');
});

test('a start is the next time of day it names, or a moment', () => {
  assert.equal(startOf('09:30', at(18, 9)), at(18, 9, 30));
  assert.equal(startOf('08:00', at(18, 9)), at(19, 8));
  assert.equal(startOf(new Date(at(20, 7)).toISOString(), at(18, 9)), at(20, 7));
  assert.equal(startOf('明天', at(18, 9)), null);
});

test('an interval of days kept to one weekday finds the time that falls on it, however many intervals on', () => {
  // Every three days, Mondays only: from a Monday, the next Monday on the interval is three weeks on.
  const monday = new Date(2026, 10, 2, 9, 0).getTime();
  const next = nextTime({ daily: null, everyMinutes: 3 * 24 * 60, days: [1], until: null }, monday, monday);
  assert.equal(next, new Date(2026, 10, 23, 9, 0).getTime());
});
