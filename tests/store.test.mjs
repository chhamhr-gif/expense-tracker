import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanExpense, createStore, currentRate, findDuplicates, isRealDate, parseNumber,
  shiftMonth, summarize, toCsv, toMinor, usdMinor,
} from '../docs/js/store.js';

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

let counter = 0;
const expense = (extra = {}) => cleanExpense({
  id: `id-${counter += 1}`, date: '2026-12-05', time: '12:30', amount: 100, currency: 'USD',
  merchant: 'ร้านกาแฟ', category: 'food', createdAt: counter, ...extra,
}).value;

const DATA = 'expense-tracker:data';

test('money is added in whole minor units', () => {
  assert.equal(toMinor(0.1, 'THB') + toMinor(0.2, 'THB'), 30);
  assert.equal(toMinor(1.005, 'USD'), 101);
  assert.equal(toMinor(4100, 'KHR'), 4100);
});

test('typed numbers accept commas, Thai and Khmer digits, and reject junk', () => {
  assert.equal(parseNumber('1,234.50'), 1234.5);
  assert.equal(parseNumber('๑๒๓.๕'), 123.5);
  assert.equal(parseNumber('១២៣'), 123);
  for (const bad of ['', '-5', '1e5', 'abc', '1.2.3', null, NaN]) assert.equal(parseNumber(bad), null);
});

test('dates must exist', () => {
  assert.ok(isRealDate('2028-02-29'));
  for (const bad of ['2026-02-29', '2569-01-01', '2026-13-01', '5/12/2026', '', null]) {
    assert.ok(!isRealDate(bad));
  }
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
});

const RATES = { perUsd: { KHR: 4000, THB: 32 }, date: '2026-12-22', fetchedAt: 1 };

test('totals are in dollars, using each expense’s own rate', () => {
  const list = [
    expense({ amount: 10.1 }),
    expense({ amount: 40000, currency: 'KHR', perUsd: 4000, category: 'shopping' }),
    expense({ amount: 41000, currency: 'KHR', perUsd: 4100, category: 'shopping' }),
    expense({ amount: 64, currency: 'THB', perUsd: 32 }),
    expense({ amount: 5000, currency: 'KHR' }),
    expense({ date: '2026-11-30', amount: 999 }),
  ];
  const result = summarize(list, '2026-12');
  assert.equal(result.count, 5);
  assert.equal(result.totalUsd, 1010 + 1000 + 1000 + 200);
  assert.equal(result.unrated, 1);
  assert.deepEqual(result.byCurrency, { USD: 1010, KHR: 86000, THB: 6400 });
  assert.deepEqual(result.byCategory, [
    { category: 'shopping', usd: 2000 }, { category: 'food', usd: 1210 },
  ]);
});

test('rates are never invented', () => {
  assert.equal(currentRate('KHR', null), null);
  assert.equal(currentRate('KHR', RATES), 4000);
  assert.equal(currentRate('USD', null), 1);
  assert.equal(usdMinor(expense({ currency: 'KHR', perUsd: 0 })), null);
});

test('duplicates are found by reference or by date, amount, currency and shop', () => {
  const saved = expense({ reference: 'BB-2026 1205', merchant: 'ร้าน กาแฟ' });
  const find = (extra) => findDuplicates(expense(extra), [saved]).map((d) => d.reason);
  assert.deepEqual(find({ reference: 'bb20261205', amount: 5, date: '2026-01-01' }), ['reference']);
  assert.deepEqual(find({ merchant: 'ร้านกาแฟ' }), ['same']);
  assert.deepEqual(find({ merchant: 'ร้านกาแฟ', currency: 'THB' }), []);
  assert.deepEqual(find({ merchant: 'ร้านกาแฟ', amount: 100.01 }), []);
  assert.deepEqual(findDuplicates(saved, [saved]), []);
});

test('duplicate matching keeps Thai and Khmer vowel marks', () => {
  assert.deepEqual(findDuplicates(expense({ merchant: 'ปี' }), [expense({ merchant: 'ปู' })]), []);
  assert.deepEqual(findDuplicates(expense({ merchant: 'គី' }), [expense({ merchant: 'គូ' })]), []);
});

test('CSV opens safely in Excel', () => {
  const csv = toCsv([expense({
    merchant: '=HYPERLINK("x")', note: 'a, "b"\nc', reference: '012345678901234567', amount: 12.5,
  })]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(csv.includes('"a, ""b""\nc"'));
  assert.ok(csv.includes("'012345678901234567"));
  assert.ok(csv.includes('12.50,USD,1,12.50'));
});

test('CSV leaves the dollar amount empty when there is no rate', () => {
  assert.ok(toCsv([expense({ currency: 'KHR', amount: 300 })]).includes('300,KHR,,,'));
});

test('expenses can be saved, edited and deleted', () => {
  const store = createStore(memoryStorage());
  const saved = store.save(expense({ note: 'ข้าว' }));
  store.save({ ...saved, note: 'บาย' });
  assert.deepEqual(store.load().expenses.map((e) => e.note), ['บาย']);
  store.remove(saved.id);
  assert.equal(store.load().expenses.length, 0);
  assert.throws(() => store.save({ ...saved, amount: 0 }), { code: 'invalid' });
});

test('two open tabs do not overwrite each other', () => {
  const storage = memoryStorage();
  const [a, b] = [createStore(storage), createStore(storage)];
  a.load(); b.load();
  a.save(expense()); b.save(expense());
  assert.equal(a.load().expenses.length, 2);
});

test('damaged data is never overwritten', () => {
  const storage = memoryStorage({ [DATA]: '{oops' });
  const store = createStore(storage);
  assert.throws(() => store.load(), { code: 'corrupt' });
  assert.throws(() => store.save(expense()), { code: 'corrupt' });
  assert.equal(storage.map.get(DATA), '{oops');
  store.startFresh();
  assert.equal(store.load().expenses.length, 0);
  assert.equal(storage.map.get('expense-tracker:damaged-data'), '{oops');
});

test('a single unreadable record is set aside and survives later saves', () => {
  const bad = { id: 'x', amount: 'lots' };
  const storage = memoryStorage({ [DATA]: JSON.stringify({ expenses: [expense(), bad] }) });
  const store = createStore(storage);
  store.save(expense());
  store.save(expense());
  assert.equal(store.load().expenses.length, 3);
  assert.deepEqual(store.load().unreadable, [bad]);
});

test('full storage is reported and leaves old data alone', () => {
  const storage = memoryStorage();
  const store = createStore(storage);
  store.save(expense());
  const before = storage.map.get(DATA);
  storage.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
  assert.throws(() => store.save(expense()), { code: 'quota' });
  assert.equal(storage.map.get(DATA), before);
});

test('backup leaves the API key out, and restore only adds', () => {
  const store = createStore(memoryStorage());
  store.saveApiKey('sk-test-not-a-real-key');
  const kept = store.save(expense({ note: 'original' }));
  const gone = store.save(expense());
  const text = store.backup();
  assert.ok(!text.includes('sk-test'));

  store.save({ ...kept, note: 'changed later' });
  store.remove(gone.id);
  assert.deepEqual(store.restore(text), { added: 1, existing: 1, invalid: 0 });
  assert.equal(store.load().expenses.find((e) => e.id === kept.id).note, 'changed later');

  const other = createStore(memoryStorage());
  other.restore(text);
  assert.equal(other.load().expenses.length, 2);
  assert.throws(() => other.restore('{}'), { code: 'badBackup' });
  assert.throws(() => other.restore('nope'), { code: 'badBackup' });
});

test('new rates fill in missing ones and leave saved rates alone', () => {
  const store = createStore(memoryStorage());
  store.save(expense({ currency: 'KHR', perUsd: 4100 }));
  store.save(expense({ currency: 'KHR' }));
  store.fillMissingRates();
  assert.deepEqual(store.load().expenses.map((e) => e.perUsd), [4100, null]);
  store.saveRates(RATES);
  store.fillMissingRates();
  assert.deepEqual(store.load().expenses.map((e) => e.perUsd), [4100, 4000]);
});

test('damaged saved rates are ignored', () => {
  for (const bad of ['{oops', '{}', JSON.stringify({ ...RATES, perUsd: { KHR: -1, THB: 32 } })]) {
    assert.equal(createStore(memoryStorage({ 'expense-tracker:rates': bad })).rates(), null);
  }
});

test('expenses saved by the first version, with baht rates, still load', () => {
  const { perUsd, ...old } = expense({ currency: 'KHR', amount: 8000 });
  const storage = memoryStorage({ [DATA]: JSON.stringify({ expenses: [{ ...old, rateToThb: 0.008 }] }) });
  const store = createStore(storage);
  store.saveRates(RATES);
  store.fillMissingRates();
  assert.equal(usdMinor(store.load().expenses[0]), 200);
});

test('first launch is in Khmer; bad settings and keys are rejected', () => {
  const store = createStore(memoryStorage({ 'expense-tracker:settings': 'broken' }));
  assert.equal(store.settings().lang, 'km');
  assert.equal(store.saveSettings({ lang: 'fr' }).lang, 'km');
  assert.equal(store.saveSettings({ lang: 'th' }).lang, 'th');
  assert.throws(() => store.saveApiKey('คีย์ของฉัน'), { code: 'badKeyFormat' });
});
