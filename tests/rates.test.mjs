import test from 'node:test';
import assert from 'node:assert/strict';
import { isStale, mayAskAgain, readRates } from '../docs/js/rates.js';

const BODY = {
  result: 'success', base_code: 'USD', time_last_update_unix: 1797897751,
  rates: { USD: 1, KHR: 4080.69, THB: 34.17, EUR: 0.9 },
};
const HOUR = 3_600_000;

test('a good reply gives riel and baht rates with their date', () => {
  assert.deepEqual(readRates(BODY, 5), {
    perUsd: { KHR: 4080.69, THB: 34.17 }, date: '2026-12-22', fetchedAt: 5,
  });
});

test('bad replies are refused instead of saved', () => {
  const bad = [
    null, {}, { ...BODY, result: 'error' }, { ...BODY, base_code: 'EUR' },
    { ...BODY, rates: { THB: 34 } }, { ...BODY, rates: { KHR: 0, THB: 34 } },
    { ...BODY, rates: { KHR: '4080', THB: 34 } }, { ...BODY, time_last_update_unix: undefined },
  ];
  for (const body of bad) assert.throws(() => readRates(body));
});

test('rates are reloaded twice a day and never more than hourly', () => {
  const rates = { fetchedAt: 100 * HOUR };
  assert.ok(isStale(null));
  assert.ok(!isStale(rates, 111 * HOUR));
  assert.ok(isStale(rates, 113 * HOUR));
  assert.ok(isStale(rates, 99 * HOUR)); // the device clock was wrong
  assert.ok(!mayAskAgain(rates, 100.5 * HOUR));
  assert.ok(mayAskAgain(rates, 101.5 * HOUR));
});
