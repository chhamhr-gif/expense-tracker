import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODEL, SCHEMA, buildRequest, errorCode, fixDate, isModelName, readAnswer,
  scanReceipt, targetSize, toDraft,
} from '../docs/js/scan.js';

const TODAY = '2026-12-22';
const ANSWER = {
  isReceipt: true, date: '2026-12-20', time: '18:05', amount: 245.5, currency: 'THB',
  merchant: '7-Eleven', category: 'food', paymentMethod: 'cash', reference: 'R#001', uncertainFields: [],
};
const reply = (answer, extra = {}) => ({
  status: 'completed',
  output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
  usage: { input_tokens: 1200, output_tokens: 90 },
  ...extra,
});

async function scan(handler, options = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init.body && JSON.parse(init.body) });
    return handler(calls.length, init);
  };
  try {
    const result = await scanReceipt({
      apiKey: 'sk-test', model: DEFAULT_MODEL, dataUrl: 'data:image/jpeg;base64,AA', today: TODAY, ...options,
    });
    return { result, calls };
  } finally {
    globalThis.fetch = original;
  }
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('Buddhist Era dates become Gregorian', () => {
  assert.deepEqual(fixDate('2569-12-05', TODAY), { date: '2026-12-05', guessed: false });
  assert.deepEqual(fixDate('๒๕๖๙-๑๒-๐๕', TODAY), { date: '2026-12-05', guessed: false });
  assert.deepEqual(fixDate('2069-12-05', TODAY), { date: '2026-12-05', guessed: true });
  assert.deepEqual(fixDate('1969-12-05', TODAY), { date: '2026-12-05', guessed: true });
  assert.deepEqual(fixDate('2026-12-05', TODAY), { date: '2026-12-05', guessed: false });
  assert.equal(fixDate('2026-02-30', TODAY).date, '');
  assert.equal(fixDate(null, TODAY).date, '');
});

test('a clear answer needs no checks', () => {
  const { fields, check } = toDraft(ANSWER, TODAY);
  assert.deepEqual(check, []);
  assert.equal(fields.amount, '245.5');
  assert.equal(fields.source, 'scan');
});

test('missing, impossible or doubtful fields are flagged, not guessed', () => {
  const { fields, check } = toDraft({
    ...ANSWER, date: null, amount: null, currency: null, merchant: null, category: 'pizza',
    time: '99:99', uncertainFields: ['reference', 'bogus'],
  }, TODAY);
  assert.deepEqual(check.sort(), ['amount', 'category', 'currency', 'date', 'merchant', 'reference']);
  assert.equal(fields.amount, '');
  assert.equal(fields.date, '');
  assert.equal(fields.time, '');
  assert.deepEqual(toDraft({ ...ANSWER, date: '2026-12-25' }, TODAY).check, ['date']);
  assert.deepEqual(toDraft({ ...ANSWER, date: '2024-01-01' }, TODAY).check, ['date']);
});

test('photos shrink, and long receipts keep readable width', () => {
  assert.deepEqual(targetSize(3000, 4000), { width: 960, height: 1280 });
  assert.deepEqual(targetSize(800, 600), { width: 800, height: 600 });
  const long = targetSize(1200, 4000);
  assert.equal(long.width, 640);
  assert.ok(targetSize(1000, 9000).height <= 2400);
});

test('request is strict, unstored and uses the chosen model', () => {
  const body = buildRequest({ model: 'my-model', dataUrl: 'data:x', today: TODAY });
  assert.equal(body.model, 'my-model');
  assert.equal(body.store, false);
  assert.equal(body.text.format.strict, true);
  assert.deepEqual([...SCHEMA.required].sort(), Object.keys(SCHEMA.properties).sort());
  assert.ok(!('reasoning' in buildRequest({ model: 'm', dataUrl: 'd', today: TODAY, reasoning: false })));
});

test('model names', () => {
  for (const good of ['gpt-6-luna', 'ft:gpt-5.4-mini:me::abc']) assert.ok(isModelName(good));
  for (const bad of ['', 'gpt 6', 'โมเดล', 'a"b']) assert.ok(!isModelName(bad));
});

test('a successful scan returns the draft and token use', async () => {
  const { result, calls } = await scan(() => json(reply(ANSWER)));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
  assert.equal(result.fields.merchant, '7-Eleven');
  assert.deepEqual(result.usage, { input: 1200, output: 90, total: 1290, model: DEFAULT_MODEL });
});

test('models without a reasoning setting are retried once without it', async () => {
  const { calls } = await scan((n) => (n === 1
    ? json({ error: { param: 'reasoning.effort', message: 'Unsupported parameter' } }, 400)
    : json(reply(ANSWER))));
  assert.equal(calls.length, 2);
  assert.ok('reasoning' in calls[0].body);
  assert.ok(!('reasoning' in calls[1].body));
});

test('answers that cannot be used', () => {
  const code = (body) => { try { readAnswer(body); return 'none'; } catch (e) { return e.code; } };
  assert.equal(code(reply({ ...ANSWER, isReceipt: false })), 'notReceipt');
  assert.equal(code({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }), 'refused');
  assert.equal(code({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }), 'incomplete');
  assert.equal(code({ status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] }), 'refused');
  assert.equal(code({ status: 'completed', output: [] }), 'badReply');
  assert.equal(code(reply('text')), 'badReply');
  assert.equal(code({}), 'badReply');
});

test('each HTTP failure has its own message', () => {
  const cases = [
    [401, {}, 'badKey'], [403, {}, 'forbidden'], [404, {}, 'noModel'],
    [400, { error: { code: 'model_not_found' } }, 'noModel'],
    [429, { error: { code: 'insufficient_quota' } }, 'noCredit'], [429, {}, 'rateLimit'],
    [500, null, 'server'], [400, {}, 'badRequest'],
  ];
  for (const [status, body, expected] of cases) assert.equal(errorCode(status, body), expected);
});

test('missing key, offline, timeout, cancel and a broken page', async () => {
  const hang = (_n, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  await assert.rejects(scan(() => json({}), { apiKey: '' }), { code: 'noKey' });
  await assert.rejects(scan(() => { throw new TypeError('Failed to fetch'); }), { code: 'offline' });
  // The interval keeps Node alive: timers behind AbortSignal.timeout do not.
  const alive = setInterval(() => {}, 1000);
  await assert.rejects(scan(hang, { timeoutMs: 20 }), { code: 'timeout' });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(scan(hang, { signal: controller.signal }), { code: 'cancelled' });
  clearInterval(alive);
  await assert.rejects(scan(() => new Response('<html>', { status: 502 })), { code: 'server' });
  await assert.rejects(scan(() => new Response('<html>')), { code: 'badReply' });
});

test('replies the browser hides are not mistaken for a lost connection', async () => {
  const hiddenThen = (status) => (n) => {
    if (n === 1) throw new TypeError('Failed to fetch');
    return json({}, status);
  };
  await assert.rejects(scan(hiddenThen(401)), { code: 'badKey' });
  await assert.rejects(scan(hiddenThen(200)), { code: 'hidden' });
});
