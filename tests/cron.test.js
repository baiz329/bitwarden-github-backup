'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const cron = require('../src/lib/cron');

test('cron parses a daily expression', () => {
  const parsed = cron.parse('0 3 * * *');
  assert.deepEqual(parsed.minutes, [0]);
  assert.deepEqual(parsed.hours, [3]);
});

test('cron next run is strictly in the future', () => {
  const from = new Date(2026, 10, 27, 2, 30, 0);
  const next = cron.nextRun('0 3 * * *', from);
  assert.equal(next.getDate(), 27);
  assert.equal(next.getHours(), 3);
  assert.equal(next.getMinutes(), 0);
});

test('cron rolls over to the next day', () => {
  const from = new Date(2026, 10, 27, 4, 0, 0);
  const next = cron.nextRun('0 3 * * *', from);
  assert.equal(next.getDate(), 28);
  assert.equal(next.getHours(), 3);
});

test('cron step values work', () => {
  const from = new Date(2026, 10, 27, 10, 7, 0);
  const next = cron.nextRun('*/15 * * * *', from);
  assert.equal(next.getMinutes(), 15);
  assert.equal(next.getHours(), 10);
});

test('cron day-of-week restriction works', () => {
  // 2026-11-27 is a Friday, next Sunday 04:00 is the 29th
  const from = new Date(2026, 10, 27, 12, 0, 0);
  const next = cron.nextRun('0 4 * * 0', from);
  assert.equal(next.getDay(), 0);
  assert.equal(next.getDate(), 29);
});

test('cron rejects malformed expressions', () => {
  assert.throws(() => cron.parse('0 3 * *'), /exactly 5 fields/);
  assert.throws(() => cron.parse('61 3 * * *'), /out of range/);
  assert.throws(() => cron.parse('0 3 * * abc'), /out of range/);
});

test('cron aliases are supported', () => {
  assert.equal(cron.parse('@daily').expression, '0 0 * * *');
});

test('cron describe produces a readable hint', () => {
  assert.match(cron.describe('0 3 * * *'), /每天 03:00/);
  assert.match(cron.describe('0 */6 * * *'), /每天 0,6,12,18 点的 00 分/);
});

test('cron 0-7 means every day, not Sunday only', () => {
  const parsed = cron.parse('0 3 * * 0-7');
  assert.deepEqual([...parsed.dows].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);
});

test('cron 7 alone still means Sunday', () => {
  const parsed = cron.parse('0 3 * * 7');
  assert.deepEqual([...parsed.dows], [0]);
});

test('cron 29 Feb is reachable (was unreachable with the 800-day search)', () => {
  // 2027 is not a leap year; the next 29 Feb after 2027-03-01 is 2028-02-29.
  const from = new Date(2027, 2, 1, 0, 0, 0);
  const next = cron.nextRun('0 0 29 2 *', from);
  assert.ok(next, '29 Feb must be found within the search window');
  assert.equal(next.getFullYear(), 2028);
  assert.equal(next.getMonth(), 1);
  assert.equal(next.getDate(), 29);
});
