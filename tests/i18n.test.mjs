import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MESSAGES, formatDate, formatDay, formatMoney, formatMonth, formatRate, translate,
} from '../docs/js/i18n.js';
import { CATEGORIES, PAYMENT_METHODS } from '../docs/js/store.js';

const source = (name) => readFileSync(new URL(`../docs/js/${name}.js`, import.meta.url), 'utf8');

test('all three languages have the same keys and placeholders', () => {
  const holes = (text) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const lang of ['km', 'th']) {
    assert.deepEqual(Object.keys(MESSAGES[lang]).sort(), Object.keys(MESSAGES.en).sort());
    for (const [key, text] of Object.entries(MESSAGES[lang])) {
      assert.ok(text.trim(), key);
      assert.deepEqual(holes(text), holes(MESSAGES.en[key]), `${lang} ${key}`);
    }
  }
});

test('Khmer and Thai text is not mixed up', () => {
  for (const [key, text] of Object.entries(MESSAGES.km)) assert.ok(!/[\u0E00-\u0E7F]/.test(text), key);
  for (const [key, text] of Object.entries(MESSAGES.th)) assert.ok(!/[\u1780-\u17FF]/.test(text), key);
});

test('every key and error code used by the app has text', () => {
  const app = source('app');
  const used = [...app.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]);
  assert.ok(used.length > 50);
  for (const key of used) assert.ok(key in MESSAGES.en, key);
  const codes = [...(source('scan') + source('store') + source('app')).matchAll(/(?:ScanError|StoreError)\('(\w+)'/g)]
    .map((m) => m[1]).filter((c) => !['cancelled', 'invalid'].includes(c));
  const http = [...source('scan').matchAll(/return '(\w+)';/g)].map((m) => m[1]);
  for (const code of [...codes, ...http, 'quota', 'unavailable', 'refused', 'incomplete', 'offline', 'hidden',
    'cloudCode', 'cloudSheet', 'cloudBusy', 'cloudReach', 'cloudReply']) {
    assert.ok(`fail.${code}` in MESSAGES.en, code);
  }
  for (const c of CATEGORIES) assert.ok(`cat.${c}` in MESSAGES.en);
  for (const p of PAYMENT_METHODS) assert.ok(`pay.${p}` in MESSAGES.en);
});

test('Thai shows Buddhist years; all languages keep 0–9 digits', () => {
  assert.match(formatMonth('th', '2026-12'), /^ธันวาคม 2569$/);
  assert.match(formatDate('en', '2026-12-05'), /^5 December 2026$/);
  // Exact text: browsers have no Khmer dates, so the app must not rely on Intl.
  assert.equal(formatMonth('km', '2026-12'), 'ធ្នូ 2026');
  assert.equal(formatDate('km', '2026-12-05'), '5 ធ្នូ 2026');
  assert.equal(formatDay('km', '2026-12-05'), 'ថ្ងៃសៅរ៍ ទី5 ធ្នូ');
  assert.match(formatDay('th', '2026-12-05'), /เสาร์/);
});

test('money', () => {
  assert.equal(formatMoney(123456789, 'THB'), '1,234,567.89 ฿');
  assert.equal(formatMoney(4000, 'KHR'), '4,000 ៛');
  assert.equal(formatMoney(1250, 'USD'), '$12.50');
  assert.equal(formatRate('KHR', 4080.69), '1 USD = 4,081 ៛');
  assert.equal(translate('en', 'set.keySaved', { end: 'abcd' }), 'Saved key ending in abcd');
});
