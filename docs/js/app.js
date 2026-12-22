// Screens and events. Text always goes in as text nodes, never as HTML, because
// shop names and notes can come from a photo or a restored file.

import { exchange, isCloudUrl } from './cloud.js';
import {
  LANGUAGES, formatDate, formatDateTime, formatDay, formatMoney, formatMonth, formatRate, translate,
} from './i18n.js';
import { CREDIT, fetchRates, isStale, mayAskAgain } from './rates.js';
import {
  DEFAULT_MODEL, MODELS, isModelName, scanReceipt, shrinkImage,
} from './scan.js';
import {
  CATEGORIES, CURRENCIES, LIMITS, PAYMENT_METHODS, StoreError, cleanExpense, createStore, currentRate,
  findDuplicates, isRealDate, localToday, parseNumber, shiftMonth, sortNewestFirst, summarize,
  toCsv, toMinor, usdMinor,
} from './store.js';

const store = createStore({
  // Looked up on each call: just touching localStorage throws in some browsers.
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key),
});

const state = {
  view: 'home',
  month: localToday().slice(0, 7),
  filter: '',
  settings: { lang: 'km', model: '' },
  rates: null, // { perUsd, date, fetchedAt } once loaded
  cloud: null, // { url, code, syncedAt } once connected
  waiting: 0, // changes the Google Sheet has not received
  skipped: 0, // rows in the Google Sheet that cannot be read
  expenses: [],
  unreadable: 0,
  broken: '', // 'corrupt' or 'unavailable'
  scan: null, // { photo, error, controller } while a photo is being read
  draft: null, // the expense in the form
};

const main = document.getElementById('main');
const nav = document.getElementById('nav');
const toastBox = document.getElementById('toast');

const t = (key, values) => translate(state.settings.lang, key, values);
const model = () => state.settings.model || DEFAULT_MODEL;
const failText = (error) => {
  const key = `fail.${error?.code}`;
  const text = t(key, { model: model() });
  if (text !== key) return text;
  console.error(error);
  return t('fail.unknown');
};

// ---------- Small helpers ----------

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
    else if (name !== 'value') element.setAttribute(name, value === true ? '' : value);
  }
  element.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  if ('value' in props) element.value = props.value; // after options exist
  return element;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const button = (label, onclick, kind = '') => h('button', { type: 'button', class: `button ${kind}`, onclick }, label);
const heading = (text) => h('h1', { tabindex: '-1' }, text);

let toastTimer;
function toast(text, seconds = 3) {
  clearTimeout(toastTimer);
  toastBox.textContent = text;
  toastTimer = setTimeout(() => { toastBox.textContent = ''; }, seconds * 1000);
}
const toastError = (error) => toast(failText(error), 9);

/** Runs a change to stored data. Returns false, with a message, if it failed. */
function attempt(action) {
  try {
    action();
    return true;
  } catch (error) {
    toastError(error);
    return false;
  }
}

function ask({ title, body, yes, no, danger = false }) {
  return new Promise((resolve) => {
    // Answers on the click itself: browsers can deliver "close" late, which left
    // an old dialog behind to catch the next click. "close" still covers Esc.
    const finish = (answer) => {
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(answer);
    };
    const dialog = h('dialog', { 'aria-labelledby': 'ask-title', onclose: () => finish(false) },
      h('h2', { id: 'ask-title' }, title),
      ...[body].flat().map((part) => (typeof part === 'string' ? h('p', {}, part) : part)),
      h('div', { class: 'actions' },
        button(no, () => finish(false), danger ? '' : 'main'),
        button(yes, () => finish(true), danger ? 'danger' : '')));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(false);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = h('a', { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function refresh() {
  try {
    state.settings = store.settings();
    state.rates = store.rates();
    if (state.rates) store.fillMissingRates();
    state.cloud = store.cloud();
    const { expenses, unreadable, pending, skipped } = store.load();
    Object.assign(state, {
      expenses, skipped, unreadable: unreadable.length, waiting: Object.keys(pending).length, broken: '',
    });
  } catch (error) {
    Object.assign(state, { expenses: [], unreadable: 0, broken: error.code ?? 'unavailable' });
  }
}

/** Redraws only what new data affects, so nothing being typed is lost. */
function redraw() {
  if (state.view === 'home' || state.view === 'history') render();
  else if (state.view === 'form') showConverted();
  else if (state.view === 'settings') {
    document.getElementById('rates')?.replaceWith(rateSettings());
    if (state.cloud) document.getElementById('cloud')?.replaceWith(cloudSettings());
  }
}

// ---------- Google Sheet ----------

let syncing = null;

async function syncUntilDone() {
  do {
    const connection = store.cloud();
    if (!connection) return;
    const sent = store.outgoing();
    const rows = await exchange(connection, sent);
    if (store.cloud()?.code !== connection.code) return; // disconnected meanwhile
    store.applyCloud(rows, sent);
    refresh(); // may add exchange rates, which then need sending too
  } while (store.outgoing().length);
}

/** Resolves to null when everything is in the sheet, or to the error. */
function sync() {
  syncing ??= syncUntilDone().then(() => null, (error) => error).finally(() => {
    syncing = null;
    refresh();
    redraw();
  });
  return syncing;
}

async function syncNow() {
  const error = await sync();
  if (error) toastError(error);
  else toast(t('cloud.done'));
}

/** After a change here: sends it without holding up the person using the app. */
function sendChanges() {
  refresh();
  if (state.cloud && state.waiting) sync();
}

const syncIfOld = () => {
  if (state.cloud && Date.now() - state.cloud.syncedAt > 60_000) sync();
};
addEventListener('online', () => { if (state.cloud) sync(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncIfOld(); });

// ---------- Exchange rates ----------

let rateRequest = null;

/** Loads new rates if needed. Returns false only when a needed load failed. */
async function updateRates() {
  if (!mayAskAgain(state.rates)) return true;
  rateRequest ??= fetchRates().finally(() => { rateRequest = null; });
  try {
    store.saveRates(await rateRequest);
  } catch (error) {
    console.warn('Exchange rates:', error);
    return false;
  }
  sendChanges();
  redraw();
  return true;
}

async function updateRatesNow() {
  toast(await updateRates() ? t('done.rates') : t('fail.rates'), 5);
}

const updateOldRates = () => { if (isStale(state.rates)) updateRates(); };
addEventListener('online', updateOldRates);
document.addEventListener('visibilitychange', () => { if (!document.hidden) updateOldRates(); });

const rateCredit = () => h('a', { href: CREDIT.url, target: '_blank', rel: 'noopener noreferrer' }, CREDIT.text);

// ---------- Moving between screens ----------

const hasUnsavedDraft = () => state.view === 'form' && Boolean(state.draft?.changed);

async function mayLeave() {
  if (!hasUnsavedDraft()) return true;
  return ask({
    title: t('leave.title'), body: t('leave.body'), yes: t('act.discard'), no: t('act.keep'), danger: true,
  });
}

function show(view) {
  if (view === 'scan' && state.scan?.result) { // finished while another screen was open
    openResult();
    return;
  }
  if (view !== 'form') state.draft = null;
  state.view = view;
  refresh();
  render();
  scrollTo(0, 0);
  main.querySelector('h1')?.focus({ preventScroll: true });
}

function go(view) {
  if (view !== state.view) history.pushState({ view }, '', `#${view}`);
  show(view);
}

async function navigate(view) {
  if (await mayLeave()) go(view);
}

addEventListener('popstate', async (event) => {
  const wanted = event.state?.view ?? 'home';
  const target = wanted === 'form' ? 'home' : wanted;
  if (hasUnsavedDraft()) {
    history.pushState({ view: 'form' }, '', '#form'); // stay here until answered
    if (await mayLeave()) go(target);
    return;
  }
  show(target);
});

addEventListener('beforeunload', (event) => {
  if (hasUnsavedDraft()) event.preventDefault();
});

// Another tab changed the data.
addEventListener('storage', () => {
  if (state.view === 'home' || state.view === 'history') {
    refresh();
    render();
  }
});

function render() {
  const { lang } = state.settings;
  document.documentElement.lang = lang;
  document.title = t('app.title');
  document.body.dataset.view = state.view;
  document.body.toggleAttribute('data-photo', state.view === 'form' && Boolean(state.draft?.photo));
  const views = { home: homeView, scan: scanView, form: formView, history: historyView, settings: settingsView };
  main.replaceChildren(...[views[state.view]()].flat(2).filter(Boolean));

  const current = state.view === 'form' ? (state.draft.mode === 'edit' ? 'history' : 'scan') : state.view;
  const tab = (view, label) => h('button', {
    type: 'button', 'aria-current': current === view && 'page', onclick: () => navigate(view),
  }, icon(view), h('span', {}, label));
  nav.replaceChildren(
    tab('home', t('nav.home')),
    tab('scan', t('nav.scan')),
    tab('history', t('nav.history')),
    tab('settings', t('nav.settings')),
  );
}

// ---------- Shared pieces ----------

function problems() {
  if (state.broken === 'corrupt') {
    return h('div', { class: 'notice error', role: 'alert' },
      h('p', {}, t('fail.corrupt')),
      button(t('fix.download'), () => attempt(() => download('expenses-damaged.txt', store.damagedText(), 'text/plain'))),
      button(t('fix.fresh'), async () => {
        const sure = await ask({
          title: t('fix.freshTitle'), body: t('fix.freshBody'), yes: t('fix.fresh'), no: t('act.cancel'), danger: true,
        });
        if (sure && attempt(() => store.startFresh())) show('home');
      }, 'danger'));
  }
  if (state.broken) return h('p', { class: 'notice error', role: 'alert' }, t('fail.unavailable'));
  const link = (label, onclick) => h('button', { type: 'button', class: 'link', onclick }, label);
  const notices = [
    state.unreadable && h('p', { class: 'notice' }, t('fail.unreadable', { n: state.unreadable })),
    state.skipped && h('p', { class: 'notice' }, t('cloud.skipped', { n: state.skipped })),
    // While a sync is running the change is on its way, so there is nothing to say yet.
    state.cloud && state.waiting && !syncing && h('div', { class: 'notice' },
      h('p', {}, t('cloud.waiting', { n: state.waiting })), link(t('cloud.now'), syncNow)),
    !state.cloud && state.view !== 'settings' && h('div', { class: 'notice' },
      h('p', {}, t('cloud.none')), link(t('cloud.connect'), () => go('settings'))),
  ];
  return notices.filter(Boolean);
}

function monthPicker() {
  const move = (by) => () => {
    state.month = shiftMonth(state.month, by);
    render();
    main.querySelector(`[data-move="${by}"]`).focus();
  };
  const arrow = (by, label) => h('button', {
    type: 'button', class: 'icon-button', 'aria-label': label, 'data-move': by, onclick: move(by),
  }, icon(by < 0 ? 'prev' : 'next'));
  return h('div', { class: 'month' },
    arrow(-1, t('month.prev')),
    h('h2', { 'aria-live': 'polite' }, formatMonth(state.settings.lang, state.month)),
    arrow(1, t('month.next')));
}

const originalMoney = (expense) => formatMoney(toMinor(expense.amount, expense.currency), expense.currency);
/** Dollars, or the original amount while the rate is unknown. */
const money = (expense) => {
  const usd = usdMinor(expense);
  return usd === null ? originalMoney(expense) : formatMoney(usd, 'USD');
};

const isConverted = (expense) => expense.currency !== 'USD' && usdMinor(expense) !== null;

function entryList(expenses) {
  return h('ul', { class: 'entries' }, expenses.map((expense) => {
    const category = t(`cat.${expense.category}`);
    const details = [expense.merchant && category, expense.time].filter(Boolean).join(', ');
    return h('li', {}, h('button', { type: 'button', class: 'entry', onclick: () => editExpense(expense) },
      h('span', { class: 'name' }, expense.merchant || category),
      h('span', { class: 'money' }, money(expense)),
      h('span', { class: 'more' }, details),
      isConverted(expense) && h('span', { class: 'more original' }, originalMoney(expense)),
      expense.note && h('span', { class: 'more note' }, expense.note)));
  }));
}

function byDay(expenses) {
  const days = Map.groupBy(sortNewestFirst(expenses), (e) => e.date);
  return [...days].map(([date, items]) => {
    const total = items.reduce((sum, e) => sum + (usdMinor(e) ?? 0), 0);
    return h('section', {},
      h('div', { class: 'day-head' },
        h('h2', {}, formatDay(state.settings.lang, date)),
        total > 0 && h('span', { class: 'money' }, formatMoney(total, 'USD'))),
      entryList(items));
  });
}

const addActions = () => h('div', { class: 'actions' },
  h('button', { type: 'button', class: 'button main', onclick: () => navigate('scan') }, icon('scan'), t('act.scan')),
  button(t('act.add'), () => openForm({ mode: 'new' })));

// ---------- Home ----------

function homeView() {
  const summary = summarize(state.expenses, state.month);
  const recent = sortNewestFirst(state.expenses.filter((e) => e.date.startsWith(`${state.month}-`))).slice(0, 5);
  const currencies = Object.keys(CURRENCIES).filter((c) => summary.byCurrency[c]);
  const most = summary.byCategory[0]?.usd;

  return [
    h('div', { class: 'receipt' },
      h('h1', { class: 'hidden-label', tabindex: '-1' }, t('app.title')),
      monthPicker(),
      h('div', { class: 'total' },
        h('p', {}, t('home.total')),
        h('strong', {}, formatMoney(summary.totalUsd, 'USD')),
        state.rates && h('p', { class: 'rate' }, formatRate('KHR', state.rates.perUsd.KHR), h('br'), rateCredit())),
      currencies.some((c) => c !== 'USD') && h('section', {},
        h('h2', {}, t('home.byCurrency')),
        h('dl', { class: 'pairs' }, currencies.map((c) => h('div', {},
          h('dt', {}, c), h('dd', {}, formatMoney(summary.byCurrency[c], c)))))),
      most && h('section', {},
        h('h2', {}, t('home.byCategory')),
        h('ul', { class: 'bars' }, summary.byCategory.map(({ category, usd }) => {
          const fill = h('b');
          fill.style.width = `${(usd / most) * 100}%`;
          return h('li', {}, h('button', {
            type: 'button', class: 'bar', onclick: () => { state.filter = category; go('history'); },
          }, h('span', {}, t(`cat.${category}`)), h('span', { class: 'money' }, formatMoney(usd, 'USD')), h('i', { 'aria-hidden': 'true' }, fill)));
        })))),
    problems(),
    summary.unrated > 0 && h('div', { class: 'notice' },
      h('p', {}, t('home.unrated', { n: summary.unrated })),
      h('button', { type: 'button', class: 'link', onclick: updateRatesNow }, t('set.rateUpdate'))),
    addActions(),
    recent.length
      ? h('section', {},
        h('div', { class: 'section-head' },
          h('h2', {}, t('home.recent')),
          h('button', { type: 'button', class: 'link', onclick: () => { state.filter = ''; go('history'); } }, t('home.seeAll'))),
        entryList(recent))
      : !state.broken && h('p', { class: 'empty' }, t('home.empty')),
  ];
}

// ---------- History ----------

function historyView() {
  const items = state.expenses.filter((e) => e.date.startsWith(`${state.month}-`)
    && (!state.filter || e.category === state.filter));
  return [
    heading(t('nav.history')),
    problems(),
    monthPicker(),
    h('div', { class: 'field' },
      h('label', { for: 'filter' }, t('history.filter')),
      h('select', {
        id: 'filter',
        value: state.filter,
        onchange: (event) => {
          state.filter = event.target.value;
          render();
          document.getElementById('filter').focus();
        },
      }, h('option', { value: '' }, t('history.all')), CATEGORIES.map((c) => h('option', { value: c }, t(`cat.${c}`))))),
    ...(items.length ? byDay(items) : [h('p', { class: 'empty' }, t('history.empty'))]),
    button(t('act.add'), () => openForm({ mode: 'new' })),
  ];
}

// ---------- Scan ----------

function photoButton(label, kind, camera) {
  const input = h('input', {
    type: 'file', accept: 'image/*', capture: camera && 'environment', class: 'hidden-label',
    onchange: () => { if (input.files[0]) startScan(input.files[0]); },
  });
  return h('label', { class: `button ${kind}` }, label, input);
}

function scanView() {
  const { scan } = state;
  const title = heading(t('scan.title'));
  const photo = scan?.photo && h('img', { class: 'preview', src: scan.photo, alt: t('scan.photo') });

  if (scan && !scan.error) {
    return [title, photo, h('div', { class: 'reading', role: 'status' },
      h('p', {}, t('scan.reading')),
      h('progress', { 'aria-label': t('scan.reading') }),
      button(t('act.cancel'), () => scan.controller.abort()))];
  }

  const choose = h('div', { class: 'actions' },
    photoButton(t('scan.take'), scan ? '' : 'main', true),
    photoButton(t('scan.choose'), '', false));
  const byHand = button(t('act.add'), () => openForm({ mode: 'new', photo: scan?.photo }));
  if (!scan) return [title, choose, h('p', { class: 'hint' }, t('scan.privacy')), byHand];

  const settingsHelp = ['noKey', 'badKey', 'forbidden', 'noModel', 'badRequest', 'hidden'].includes(scan.error.code);
  return [
    title,
    h('div', { class: 'notice error', role: 'alert' },
      h('p', {}, failText(scan.error)),
      settingsHelp && h('button', { type: 'button', class: 'link', onclick: () => go('settings') }, t('nav.settings'))),
    photo,
    h('div', { class: 'actions' }, scan.photo && button(t('act.retry'), () => readPhoto(scan.photo), 'main'), byHand),
    choose,
  ];
}

async function startScan(file) {
  const scan = { photo: '', error: null, controller: new AbortController() };
  state.scan = scan;
  render();
  try {
    const photo = await shrinkImage(file);
    if (state.scan === scan) await readPhoto(photo);
  } catch (error) {
    if (state.scan !== scan) return;
    scan.error = error;
    if (state.view === 'scan') render();
  }
}

async function readPhoto(photo) {
  const scan = { photo, error: null, controller: new AbortController() };
  state.scan = scan;
  if (state.view === 'scan') render();
  try {
    const result = await scanReceipt({
      apiKey: store.apiKey(), model: model(), dataUrl: photo, today: localToday(), signal: scan.controller.signal,
    });
    if (state.scan !== scan) return;
    scan.result = result;
    if (state.view === 'scan') openResult();
  } catch (error) {
    if (state.scan !== scan) return;
    if (error.code === 'cancelled') state.scan = null;
    else scan.error = error;
    if (state.view === 'scan') render();
  }
}

function openResult() {
  const { photo, result } = state.scan;
  openForm({ mode: 'review', photo, fields: result.fields, check: result.check, usage: result.usage });
}

// ---------- Form ----------

function openForm({ mode, fields, check = [], photo = '', usage = null, original = null }) {
  state.scan = null;
  state.draft = {
    mode,
    photo,
    usage,
    original,
    check: new Set(check),
    errors: {},
    changed: mode === 'review',
    fields: fields ?? {
      date: localToday(), time: '', amount: '', currency: 'USD', merchant: '',
      category: '', paymentMethod: '', reference: '', note: '', source: 'manual',
    },
  };
  go('form');
}

function editExpense(expense) {
  openForm({ mode: 'edit', original: expense, fields: { ...expense, amount: String(expense.amount) } });
}

/** The rate this draft will be saved with. An edited expense keeps its own. */
function draftRate({ original, fields }) {
  const keeps = original?.currency === fields.currency && original.perUsd;
  return keeps ? original.perUsd : currentRate(fields.currency, state.rates);
}

function convertedText() {
  const { fields } = state.draft;
  const amount = parseNumber(fields.amount);
  const perUsd = draftRate(state.draft);
  if (fields.currency === 'USD' || !amount || !perUsd) return '';
  const usd = usdMinor({ amount, currency: fields.currency, perUsd });
  return `= ${formatMoney(usd, 'USD')} (${formatRate(fields.currency, perUsd)})`;
}

function showConverted() {
  const box = document.getElementById('converted');
  if (box) box.textContent = convertedText();
}

function formView() {
  const { draft } = state;
  const { fields } = draft;

  function field(name, control, { optional = '', error = '' } = {}) {
    control.id = `f-${name}`;
    control.name = name;
    control.value = fields[name];
    const wrong = Boolean(draft.errors[name]);
    if (wrong) control.setAttribute('aria-invalid', 'true');
    control.setAttribute('aria-describedby', `${control.id}-help`);
    const hint = h('span', { class: 'hint' }, optional);
    const wrapper = h('div', {
      class: `field ${name} ${draft.check.has(name) ? 'check' : ''} ${wrong ? 'wrong' : ''}`,
    },
    h('label', { for: control.id }, t(`field.${name}`)),
    control,
    h('div', { id: `${control.id}-help` },
      h('span', { class: 'flag look' }, t('form.check')),
      error && h('span', { class: 'flag error' }, error),
      hint));
    control.addEventListener('input', () => {
      fields[name] = control.value;
      draft.changed = true;
      draft.check.delete(name);
      delete draft.errors[name];
      control.removeAttribute('aria-invalid');
      wrapper.classList.remove('check', 'wrong');
      if (name === 'date') hint.textContent = dateHint();
      if (name === 'amount' || name === 'currency') showConverted();
    });
    return wrapper;
  }

  const dateHint = () => (isRealDate(fields.date) ? formatDate(state.settings.lang, fields.date) : '');
  const options = (values, prefix, first) => [
    first !== undefined && h('option', { value: '' }, first),
    ...values.map((v) => h('option', { value: v }, prefix ? t(prefix + v) : v)),
  ].filter(Boolean);

  const titles = { new: t('form.new'), review: t('form.review'), edit: t('form.edit') };
  const form = h('form', { class: 'panel', novalidate: true, onsubmit: (event) => { event.preventDefault(); saveDraft(); } },
    h('div', { class: 'row wide-first' },
      field('amount', h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', maxlength: '20' }), { error: t('bad.amount') }),
      field('currency', h('select', {}, options(Object.keys(CURRENCIES), '')), { error: t('bad.currency') }),
      h('output', { id: 'converted', for: 'f-amount f-currency' }, convertedText())),
    field('merchant', h('input', { type: 'text', autocomplete: 'off', maxlength: LIMITS.merchant })),
    field('category', h('select', {}, options(CATEGORIES, 'cat.', t('form.choose'))), { error: t('bad.category') }),
    h('div', { class: 'row' },
      field('date', h('input', { type: 'date', min: '2000-01-01', max: '2100-12-31' }), { optional: dateHint(), error: t('bad.date') }),
      field('time', h('input', { type: 'time' }), { error: t('bad.time') })),
    field('paymentMethod', h('select', {}, options(PAYMENT_METHODS, 'pay.', t('form.none')))),
    field('reference', h('input', { type: 'text', autocomplete: 'off', maxlength: LIMITS.reference })),
    field('note', h('textarea', { rows: '2', maxlength: LIMITS.note })),
    h('div', { class: 'actions' },
      h('button', { type: 'submit', class: 'button main' }, t('act.save')),
      button(t('act.cancel'), () => navigate(draft.mode === 'edit' ? 'history' : 'home'))),
    draft.mode === 'edit' && button(t('act.delete'), deleteDraft, 'danger'),
    draft.usage && h('p', { class: 'hint' }, t('scan.usage', draft.usage)));

  return [
    heading(titles[draft.mode]),
    draft.mode === 'review' && h('p', {}, t('form.reviewHelp')),
    draft.photo
      ? h('div', { class: 'panel with-photo' },
        h('details', { class: 'photo', open: true },
          h('summary', {}, t('scan.photo')),
          h('div', { class: 'photo-window', tabindex: '0', role: 'group', 'aria-label': t('scan.photo') },
            h('img', { src: draft.photo, alt: t('scan.photo') }))),
        form)
      : form,
  ];
}

const dialogMoney = (expense) => (isConverted(expense)
  ? `${originalMoney(expense)} (${money(expense)})` : originalMoney(expense));

async function saveDraft() {
  const { draft } = state;
  const { original } = draft;
  const { value, errors } = cleanExpense({
    ...draft.fields,
    perUsd: draftRate(draft),
  });
  if (Object.keys(errors).length) {
    draft.errors = errors;
    render();
    main.querySelector('[aria-invalid]')?.focus();
    return;
  }

  refresh(); // another tab may have saved something since
  const sameAsBefore = original && ['date', 'amount', 'currency', 'merchant', 'reference']
    .every((name) => original[name] === value[name]);
  const [match] = sameAsBefore ? [] : findDuplicates(value, state.expenses);
  if (match) {
    const { expense, reason } = match;
    const anyway = await ask({
      title: t('dup.title'),
      body: [
        reason === 'reference' ? t('dup.reference') : t('dup.same'),
        h('p', {},
          h('strong', {}, `${expense.merchant || t(`cat.${expense.category}`)} ${dialogMoney(expense)}`),
          h('br'),
          `${formatDate(state.settings.lang, expense.date)} ${expense.time}`),
      ],
      yes: t('dup.saveAnyway'),
      no: t('dup.back'),
    });
    if (!anyway || state.draft !== draft) return;
  }

  if (!attempt(() => store.save(value))) return;
  sendChanges();
  draft.changed = false;
  state.month = value.date.slice(0, 7);
  go(draft.mode === 'edit' ? 'history' : 'home');
  toast(t('done.saved'));
}

async function deleteDraft() {
  const { original } = state.draft;
  const sure = await ask({
    title: t('delete.title'),
    body: [`${original.merchant || t(`cat.${original.category}`)} ${dialogMoney(original)}`, t('delete.body')],
    yes: t('act.delete'),
    no: t('act.cancel'),
    danger: true,
  });
  if (!sure || !attempt(() => store.remove(original.id))) return;
  sendChanges();
  go('history');
  toast(t('done.deleted'));
}

// ---------- Settings ----------

function saveSettings(patch) {
  const ok = attempt(() => { state.settings = store.saveSettings(patch); });
  if (ok) toast(t('done.saved'));
  return ok;
}

function settingsView() {
  return [
    heading(t('nav.settings')),
    problems(),
    languageSettings(),
    cloudSettings(),
    keySettings(),
    modelSettings(),
    rateSettings(),
    dataSettings(),
  ];
}

function languageSettings() {
  return h('fieldset', { class: 'group' },
    h('legend', { class: 'hidden-label' }, t('set.language')),
    h('h2', { 'aria-hidden': 'true' }, t('set.language')),
    h('div', { class: 'segments' }, Object.entries(LANGUAGES).map(([lang, name]) => h('label', { lang },
      h('input', {
        type: 'radio', name: 'lang', value: lang, checked: lang === state.settings.lang,
        onchange: () => {
          if (!attempt(() => store.saveSettings({ lang }))) return;
          state.settings.lang = lang;
          render();
          main.querySelector('input[name="lang"]:checked').focus();
        },
      }), name))));
}

function cloudSettings() {
  const { cloud } = state;
  if (cloud) {
    return h('section', { class: 'group', id: 'cloud' },
      h('h2', {}, 'Google Sheet'),
      h('p', {}, t('cloud.on', { time: cloud.syncedAt ? formatDateTime(state.settings.lang, cloud.syncedAt) : '-' })),
      state.waiting > 0 && h('p', {}, t('cloud.waiting', { n: state.waiting })),
      h('div', { class: 'actions' },
        button(t('cloud.now'), syncNow),
        button(t('cloud.disconnect'), disconnectSheet, 'danger')),
      h('p', { class: 'hint' }, t('cloud.onHelp')));
  }
  const url = h('input', { id: 'cloud-url', type: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://script.google.com/macros/s/…/exec' });
  const code = h('input', { id: 'cloud-code', type: 'password', autocomplete: 'off', spellcheck: 'false' });
  const submit = h('button', { type: 'submit', class: 'button main' }, t('cloud.connect'));
  return h('section', { class: 'group', id: 'cloud' },
    h('h2', {}, 'Google Sheet'),
    h('p', {}, t('cloud.help')),
    h('form', {
      novalidate: true,
      onsubmit: async (event) => {
        event.preventDefault();
        submit.disabled = true;
        await connectSheet({ url: url.value.trim(), code: code.value.trim() });
        submit.disabled = false;
      },
    },
    h('div', { class: 'field' }, h('label', { for: 'cloud-url' }, t('cloud.url')), url),
    h('div', { class: 'field' }, h('label', { for: 'cloud-code' }, t('cloud.code')), code),
    submit));
}

async function connectSheet(connection) {
  try {
    if (!isCloudUrl(connection.url)) throw new StoreError('cloudUrl');
    store.connectCloud(connection, await exchange(connection));
  } catch (error) {
    toastError(error);
    return;
  }
  refresh();
  if (state.view === 'settings') document.getElementById('cloud').replaceWith(cloudSettings());
  await syncNow();
}

async function disconnectSheet() {
  const sure = await ask({
    title: t('cloud.offTitle'),
    body: [t('cloud.offBody'), state.waiting > 0 && t('cloud.waiting', { n: state.waiting })].filter(Boolean),
    yes: t('cloud.disconnect'),
    no: t('act.cancel'),
    danger: true,
  });
  if (!sure || !attempt(() => store.disconnectCloud())) return;
  refresh();
  render();
}

function keySettings() {
  let saved = '';
  try { saved = store.apiKey(); } catch { /* problems() already explains this */ }
  const input = h('input', { id: 'api-key', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'sk-…' });
  return h('section', { class: 'group' },
    h('h2', {}, t('set.key')),
    h('p', {}, saved ? t('set.keySaved', { end: saved.slice(-4) }) : t('set.keyNone')),
    h('form', {
      onsubmit: (event) => {
        event.preventDefault();
        if (!attempt(() => store.saveApiKey(input.value))) return;
        render();
        toast(t('done.saved'));
      },
    },
    h('div', { class: 'field' }, h('label', { for: 'api-key', class: 'hidden-label' }, t('set.key')), input),
    h('div', { class: 'actions' },
      h('button', { type: 'submit', class: 'button' }, t('act.save')),
      saved && button(t('act.remove'), async () => {
        const sure = await ask({
          title: t('set.keyRemoveTitle'), body: t('set.keyRemoveBody'), yes: t('act.remove'), no: t('act.cancel'), danger: true,
        });
        if (!sure || !attempt(() => store.removeApiKey())) return;
        render();
        toast(t('done.removed'));
      }, 'danger'))),
    h('p', { class: 'hint' }, t('set.keyHelp')));
}

function modelSettings() {
  const custom = !MODELS.includes(model());
  const input = h('input', {
    id: 'model-name', type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '100',
    value: custom ? model() : '',
  });
  const nameForm = h('form', {
    hidden: !custom,
    onsubmit: (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!isModelName(name)) toast(t('set.modelBad'), 6);
      else if (saveSettings({ model: name })) render();
    },
  },
  h('div', { class: 'field' }, h('label', { for: 'model-name' }, t('set.modelName')), input),
  h('button', { type: 'submit', class: 'button' }, t('act.save')));

  return h('section', { class: 'group' },
    h('h2', {}, t('set.model')),
    h('div', { class: 'field' },
      h('label', { for: 'model', class: 'hidden-label' }, t('set.model')),
      h('select', {
        id: 'model',
        value: custom ? 'custom' : model(),
        onchange: (event) => {
          const choice = event.target.value;
          nameForm.hidden = choice !== 'custom';
          if (choice === 'custom') input.focus();
          else saveSettings({ model: choice === DEFAULT_MODEL ? '' : choice });
        },
      },
      MODELS.map((name) => h('option', { value: name }, name === DEFAULT_MODEL ? t('set.modelDefault', { model: name }) : name)),
      h('option', { value: 'custom' }, t('set.modelCustom')))),
    nameForm,
    h('p', { class: 'hint' }, t('set.modelHelp')));
}

function rateSettings() {
  const { rates } = state;
  // Baht is listed only for people who have expenses in baht.
  const shown = ['KHR', 'THB'].filter((c) => c === 'KHR' || state.expenses.some((e) => e.currency === c));
  return h('section', { class: 'group', id: 'rates' },
    h('h2', {}, t('set.rates')),
    rates
      ? h('div', {},
        shown.map((c) => h('p', { class: 'rate-line' }, formatRate(c, rates.perUsd[c]))),
        h('p', { class: 'hint' }, t('set.rateDate', { date: formatDate(state.settings.lang, rates.date) })))
      : h('p', {}, t('set.rateNone')),
    button(t('set.rateUpdate'), updateRatesNow),
    h('p', { class: 'hint' }, t('set.ratesHelp'), h('br'), rateCredit()));
}

function dataSettings() {
  const { lang } = state.settings;
  const months = [...new Set([state.month, ...state.expenses.map((e) => e.date.slice(0, 7))])].sort().reverse();
  const range = h('select', { id: 'csv-range', value: state.month },
    months.map((m) => h('option', { value: m }, formatMonth(lang, m))),
    h('option', { value: '' }, t('set.csvAll')));

  function exportCsv() {
    refresh();
    const items = state.expenses.filter((e) => e.date.startsWith(range.value));
    if (!items.length) {
      toast(t('done.nothing'));
      return;
    }
    const prefix = { header: 'field.', category: 'cat.', payment: 'pay.' };
    const csv = toCsv(items, (kind, code) => t(prefix[kind] + code));
    download(`expenses-${range.value || 'all'}.csv`, csv, 'text/csv;charset=utf-8');
  }

  const file = h('input', {
    type: 'file', accept: 'application/json,.json', class: 'hidden-label',
    onchange: async () => {
      const chosen = file.files[0];
      file.value = '';
      if (!chosen) return;
      const text = await chosen.text();
      let result;
      if (!attempt(() => { result = store.restore(text); })) return;
      sendChanges();
      render();
      toast(t('done.restored', result), 6);
    },
  });

  return h('section', { class: 'group' },
    h('h2', {}, t('set.data')),
    !state.cloud && h('p', { class: 'hint' }, t('set.dataHelp')),
    h('div', { class: 'field' }, h('label', { for: 'csv-range' }, t('set.csvRange')), range),
    button(t('set.csv'), exportCsv),
    h('div', { class: 'actions' },
      button(t('set.backup'), () => attempt(() => download(`expenses-backup-${localToday()}.json`, store.backup(), 'application/json'))),
      h('label', { class: 'button' }, t('set.restore'), file)));
}

// ---------- Start ----------

history.replaceState({ view: 'home' }, '', location.pathname);
show('home');
updateOldRates();
if (state.cloud) sync();
