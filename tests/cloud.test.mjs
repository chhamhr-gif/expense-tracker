import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { exchange, isCloudUrl } from '../docs/js/cloud.js';
import { cleanExpense, createStore, usdMinor } from '../docs/js/store.js';

// Runs the real Code.gs against a small stand-in for a Google Sheet, so the app
// and the script are tested together. It cannot prove Google behaves the same.
function fakeGoogle() {
  const properties = new Map();
  const logs = [];
  let tab = null;
  function makeTab(maxRows = 1000) {
    const cells = Array.from({ length: maxRows }, () => Array(14).fill(''));
    const formats = Array.from({ length: maxRows }, () => Array(14).fill(''));
    const parse = (value, format) => {
      if (typeof value !== 'string') return value;
      if (value.startsWith("'")) return value.slice(1);
      if (value.startsWith('=')) return '#FORMULA';
      if (format === '@' || value === '') return value;
      return Number.isNaN(Number(value)) ? value : Number(value);
    };
    return {
      cells,
      getMaxRows: () => cells.length,
      getLastRow: () => cells.findLastIndex((row) => row.some((c) => c !== '')) + 1,
      insertRowsAfter: (_r, n) => { for (let i = 0; i < n; i += 1) { cells.push(Array(14).fill('')); formats.push(Array(14).fill('')); } },
      insertRowAfter() { this.insertRowsAfter(0, 1); },
      deleteRow: (r) => { cells.splice(r - 1, 1); formats.splice(r - 1, 1); },
      setFrozenRows() {}, setColumnWidth() {},
      getRange(r, c, h = 1, w = 1) {
        if (r + h - 1 > cells.length) throw new Error('outside the sheet');
        const each = (fn) => { for (let i = 0; i < h; i += 1) for (let j = 0; j < w; j += 1) fn(r - 1 + i, c - 1 + j, i, j); };
        const range = {
          getValues: () => cells.slice(r - 1, r - 1 + h).map((row) => row.slice(c - 1, c - 1 + w)),
          setValues(v) { each((y, x, i, j) => { cells[y][x] = parse(v[i][j], formats[y][x]); }); return range; },
          setValue(v) { each((y, x) => { cells[y][x] = parse(v, formats[y][x]); }); return range; },
          setNumberFormat(f) { each((y, x) => { formats[y][x] = f; }); return range; },
          setNumberFormats(f) { each((y, x, i, j) => { formats[y][x] = f[i][j]; }); return range; },
          setFormulaR1C1() {
            each((y) => { const [a, , p] = cells[y].slice(5, 8); cells[y][8] = p ? Math.round((a / p) * 100) / 100 : ''; });
            return range;
          },
          setFontWeight: () => range, setBackground: () => range, setFontColor: () => range, setDataValidation: () => range,
        };
        return range;
      },
    };
  }
  let asWebApp = false;
  const book = {
    getId: () => 'sheet-id',
    getSheetByName: () => tab,
    insertSheet: () => { tab = makeTab(); return tab; },
    getSpreadsheetTimeZone: () => 'UTC',
  };
  const output = (text) => ({ text, setMimeType() { return this; } });
  const context = vm.createContext({
    Date,
    console: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
    SpreadsheetApp: {
      // Google: not available when a bound script runs as a web app.
      getActiveSpreadsheet: () => (asWebApp ? null : book),
      openById: (id) => { if (id !== 'sheet-id') throw new Error('no such sheet'); return book; },
      newDataValidation: () => ({ requireValueInList() { return this; }, build() {} }),
      flush() {},
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => properties.get(k) ?? null, setProperty: (k, v) => properties.set(k, v) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: output },
    Utilities: { getUuid: () => crypto.randomUUID(), formatDate: (d, _z, f) => (f === 'HH:mm' ? d.toISOString().slice(11, 16) : d.toISOString().slice(0, 10)) },
  });
  vm.runInContext(readFileSync(new URL('../google-sheet/Code.gs', import.meta.url), 'utf8'), context);
  context.setup();
  return {
    context,
    code: () => properties.get('code'),
    get tab() { return tab; },
    dropTab: () => { tab = null; },
    rows: () => tab.cells.slice(1).filter((r) => r.some((c) => c !== '')),
    post: (contents) => {
      asWebApp = true;
      try {
        return context.doPost({ postData: { contents } }).text;
      } finally {
        asWebApp = false;
      }
    },
  };
}

const URL_OK = 'https://script.google.com/macros/s/AKfy-test_1/exec';
function memoryStorage() {
  const map = new Map();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
}
let counter = 0;
const expense = (extra = {}) => cleanExpense({
  id: `id-${counter += 1}`, date: '2026-12-05', amount: 100, currency: 'USD', merchant: 'Shop', category: 'food', createdAt: 1000 + counter, ...extra,
}).value;

function device(google) {
  const storage = memoryStorage();
  const store = createStore(storage);
  const link = () => ({ url: URL_OK, code: google.code() });
  return {
    storage,
    store,
    async connect() { store.connectCloud(link(), await exchange(link())); await this.sync(); },
    async sync() { const sent = store.outgoing(); store.applyCloud(await exchange(store.cloud(), sent), sent); },
  };
}

test.beforeEach((t) => {
  t.google = fakeGoogle();
  globalThis.fetch = async (_url, init) => new Response(t.google.post(init.body));
});

test('expenses already in the browser move to the sheet and reach a second device', async (t) => {
  const a = device(t.google);
  const saved = a.store.save(expense({ currency: 'KHR', amount: 52000, perUsd: 4080.693849, merchant: 'ផ្សារថ្មី', note: 'ของใช้', reference: '0012345678901234567' }));
  await a.connect();
  assert.equal(t.google.rows().length, 1);
  assert.equal(t.google.rows()[0][8], 12.74);
  assert.deepEqual(a.store.outgoing(), []);

  const b = device(t.google);
  await b.connect();
  assert.deepEqual(b.store.load().expenses, [saved]);
  assert.equal(usdMinor(b.store.load().expenses[0]), 1274);
});

test('edits and deletes travel both ways', async (t) => {
  const [a, b] = [device(t.google), device(t.google)];
  await a.connect(); await b.connect();
  const one = a.store.save(expense()); const two = a.store.save(expense());
  await a.sync(); await b.sync();
  b.store.save({ ...one, note: 'from b' }); b.store.remove(two.id);
  await b.sync(); await a.sync();
  assert.deepEqual(a.store.load().expenses.map((e) => e.note), ['from b']);
  assert.equal(t.google.rows().length, 1);
});

test('changes made offline wait, and survive a sync that is already under way', async (t) => {
  const a = device(t.google);
  await a.connect();
  const online = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  const first = a.store.save(expense({ note: 'one' }));
  await assert.rejects(a.sync(), { code: 'cloudReach' });
  assert.equal(a.store.outgoing().length, 1);
  globalThis.fetch = async (...args) => {
    const reply = await online(...args);
    a.store.save({ ...first, note: 'two' }); // edited while the request was running
    return reply;
  };
  await a.sync();
  assert.equal(a.store.load().expenses[0].note, 'two');
  globalThis.fetch = online;
  await a.sync();
  assert.equal(t.google.rows()[0][11], 'two');
  assert.deepEqual(a.store.outgoing(), []);
});

test('reconnecting does not overwrite newer data in the sheet', async (t) => {
  const [a, b] = [device(t.google), device(t.google)];
  const one = a.store.save(expense());
  await a.connect(); await b.connect();
  a.store.disconnectCloud();
  assert.equal(a.store.load().expenses.length, 1);
  b.store.save({ ...one, note: 'newer' }); await b.sync();
  await a.connect();
  assert.equal(a.store.load().expenses[0].note, 'newer');
});

test('text that looks like a formula stays text', async (t) => {
  const a = device(t.google);
  await a.connect();
  a.store.save(expense({ merchant: '=IMPORTXML("http://x")', note: "+1 'quoted'", reference: '-5' }));
  await a.sync();
  assert.ok(!t.google.rows()[0].includes('#FORMULA'));
  const [back] = a.store.load().expenses;
  assert.deepEqual([back.merchant, back.note, back.reference], ['=IMPORTXML("http://x")', "+1 'quoted'", '-5']);
});

test('rows typed into the sheet appear in the app; unusable ones are counted, not lost', async (t) => {
  const { cells } = t.google.tab;
  cells[1] = ['', new Date('2026-12-07T00:00:00Z'), '', 'Typed', 'food', 5, 'USD', 1, '', '', '', '', '', ''];
  cells[2] = ['', 'last week', '', 'Bad', 'food', 5, 'USD', 1, '', '', '', '', '', ''];
  const a = device(t.google);
  await a.connect();
  assert.deepEqual(a.store.load().expenses.map((e) => [e.merchant, e.date]), [['Typed', '2026-12-07']]);
  assert.equal(a.store.load().skipped, 1);
  await a.sync();
  assert.equal(a.store.load().expenses.length, 1);
  assert.equal(t.google.rows().length, 2);
});

test('a copied row gets its own ID instead of replacing the first', async (t) => {
  const a = device(t.google);
  a.store.save(expense());
  await a.connect();
  t.google.tab.cells[2] = [...t.google.tab.cells[1]];
  await a.sync();
  assert.equal(new Set(a.store.load().expenses.map((e) => e.id)).size, 2);
});

test('more expenses than one request holds, and more than the sheet has rows', async (t) => {
  const a = device(t.google);
  for (let i = 0; i < 1100; i += 1) a.store.save(expense({ amount: i + 1 }));
  await a.connect();
  while (a.store.outgoing().length) await a.sync();
  assert.equal(t.google.rows().length, 1100);
  assert.equal(a.store.load().expenses.length, 1100);
});

test('the script refuses strangers and never reports a missing tab as empty', async (t) => {
  const { google } = t;
  await assert.rejects(exchange({ url: URL_OK, code: 'wrong' }), { code: 'cloudCode' });
  assert.equal(google.post('not json'), '{"error":"request"}');
  assert.equal(google.post('null'), '{"error":"code"}');
  assert.ok(!google.context.doGet().text.includes(google.code()));
  const link = { url: URL_OK, code: google.code() };
  google.tab.cells[0][2] = 'Renamed';
  await assert.rejects(exchange(link), { code: 'cloudSheet' });
  google.dropTab();
  await assert.rejects(exchange(link), { code: 'cloudSheet' });
  globalThis.fetch = async () => new Response('<html>Sign in</html>');
  await assert.rejects(exchange(link), { code: 'cloudReply' });
});

test('running setup again keeps expenses and the code', async (t) => {
  const a = device(t.google);
  a.store.save(expense());
  await a.connect();
  const code = t.google.code();
  t.google.context.setup();
  assert.equal(t.google.code(), code);
  assert.equal(t.google.rows().length, 1);
  t.google.context.newCode();
  assert.notEqual(t.google.code(), code);
});

test('only Apps Script web app addresses are accepted, and backups hold no code', async (t) => {
  assert.ok(isCloudUrl(URL_OK));
  for (const bad of ['', 'http://script.google.com/macros/s/a/exec', 'https://script.google.com/macros/s/a/dev', 'https://evil.com/macros/s/a/exec', 'https://script.google.com.evil.com/macros/s/a/exec']) assert.ok(!isCloudUrl(bad), bad);
  const a = device(t.google);
  await a.connect();
  assert.ok(!a.store.backup().includes(t.google.code()));
});
