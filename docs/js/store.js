// Data layer: validation, totals, duplicates, CSV, backup and local storage.
// Nothing here touches the page, so all of it can be tested in Node.

export const CURRENCIES = {
  USD: { digits: 2, symbol: '$' },
  KHR: { digits: 0, symbol: '៛' },
  THB: { digits: 2, symbol: '฿' },
};

/** Currencies converted to US dollars, which every total is shown in. */
export const RATED_CURRENCIES = ['KHR', 'THB'];

export const CATEGORIES = [
  'food', 'transport', 'shopping', 'bills', 'housing',
  'health', 'education', 'entertainment', 'transfer', 'other',
];

export const PAYMENT_METHODS = ['cash', 'transfer', 'card', 'ewallet', 'other'];

export const LIMITS = { merchant: 120, reference: 80, note: 500 };

const KEYS = {
  data: 'expense-tracker:data',
  settings: 'expense-tracker:settings',
  rates: 'expense-tracker:rates',
  apiKey: 'expense-tracker:openai-key',
  cloud: 'expense-tracker:google-sheet',
  damaged: 'expense-tracker:damaged-data',
};

const MAX_AMOUNT = 1e11;

export class StoreError extends Error {
  constructor(code, cause) {
    super(code, { cause });
    this.name = 'StoreError';
    this.code = code;
  }
}

// ---------- Money ----------

/** Amount in whole minor units (satang, cents, riel). */
export function toMinor(amount, currency) {
  const factor = 10 ** CURRENCIES[currency].digits;
  // toPrecision removes binary noise first, so 1.005 rounds to 1.01, not 1.00.
  return Math.round(Number((amount * factor).toPrecision(15)));
}

export function fromMinor(minor, currency) {
  return minor / 10 ** CURRENCIES[currency].digits;
}

/** An expense in US cents, or null while its exchange rate is unknown. */
export function usdMinor(expense) {
  if (expense.currency === 'USD') return toMinor(expense.amount, 'USD');
  if (!isRate(expense.perUsd)) return null;
  return toMinor(expense.amount / expense.perUsd, 'USD');
}

function isRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** How much of a currency one US dollar buys, or null if not known yet. */
export function currentRate(currency, rates) {
  if (currency === 'USD') return 1;
  const rate = rates?.perUsd?.[currency];
  return isRate(rate) ? rate : null;
}

/** Reads typed numbers, including Thai and Khmer digits and thousands commas. */
export function parseNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = latinDigits(value).replace(/[\s,]/g, '');
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(text)) return null;
  return Number(text);
}

export function latinDigits(text) {
  return text
    .replace(/[๐-๙]/g, (d) => String(d.charCodeAt(0) - 0x0e50))
    .replace(/[០-៩]/g, (d) => String(d.charCodeAt(0) - 0x17e0));
}

// ---------- Dates ----------

export function isRealDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  if (year < 2000 || year > 2100) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function localToday(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function shiftMonth(month, by) {
  const [year, number] = month.split('-').map(Number);
  const index = year * 12 + (number - 1) + by;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

// ---------- Expenses ----------

export function newId() {
  const random = crypto.getRandomValues(new Uint32Array(2));
  return `${Date.now().toString(36)}-${[...random].map((n) => n.toString(36)).join('')}`;
}

/**
 * Checks and cleans one expense. Returns { value, errors }, where errors maps a
 * field name to true. value is only safe to save when errors is empty.
 */
export function cleanExpense(input) {
  const errors = {};
  const text = (field) => String(input?.[field] ?? '').trim().slice(0, LIMITS[field]);

  const currency = Object.hasOwn(CURRENCIES, input?.currency ?? '') ? input.currency : null;
  if (!currency) errors.currency = true;

  let amount = parseNumber(input?.amount);
  if (amount !== null && currency) amount = fromMinor(toMinor(amount, currency), currency);
  if (amount === null || amount <= 0 || amount > MAX_AMOUNT) errors.amount = true;

  const date = String(input?.date ?? '');
  if (!isRealDate(date)) errors.date = true;

  const time = String(input?.time ?? '').slice(0, 5);
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) errors.time = true;

  const category = CATEGORIES.includes(input?.category) ? input.category : null;
  if (!category) errors.category = true;

  const value = {
    id: /^[\w-]{1,64}$/.test(input?.id ?? '') ? input.id : newId(),
    date,
    time,
    amount,
    currency,
    perUsd: currency === 'USD' ? 1 : isRate(input?.perUsd) ? input.perUsd : null,
    merchant: text('merchant'),
    category,
    paymentMethod: PAYMENT_METHODS.includes(input?.paymentMethod) ? input.paymentMethod : '',
    reference: text('reference'),
    note: text('note'),
    source: input?.source === 'scan' ? 'scan' : 'manual',
    createdAt: Number.isFinite(input?.createdAt) ? input.createdAt : Date.now(),
  };
  return { value, errors };
}

export function sortNewestFirst(expenses) {
  const key = (e) => `${e.date} ${e.time || '00:00'}`;
  return [...expenses].sort((a, b) => key(b).localeCompare(key(a)) || b.createdAt - a.createdAt);
}

// Keeps combining marks (\p{M}); without them Thai and Khmer words lose vowels.
const comparable = (text) => latinDigits(text ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}\p{M}]/gu, '');

/** Saved expenses that look like the same payment: [{ expense, reason }]. */
export function findDuplicates(candidate, expenses) {
  const reference = comparable(candidate.reference);
  const merchant = comparable(candidate.merchant);
  const found = [];
  for (const expense of expenses) {
    if (expense.id === candidate.id) continue;
    if (reference.length >= 4 && reference === comparable(expense.reference)) {
      found.push({ expense, reason: 'reference' });
    } else if (
      expense.date === candidate.date
      && expense.currency === candidate.currency
      && toMinor(expense.amount, expense.currency) === toMinor(candidate.amount, candidate.currency)
      && comparable(expense.merchant) === merchant
    ) {
      found.push({ expense, reason: 'same' });
    }
  }
  return found;
}

/** Totals for one month (YYYY-MM). Dollar figures are in cents. */
export function summarize(expenses, month) {
  const items = expenses.filter((e) => e.date.startsWith(`${month}-`));
  const byCurrency = {};
  const categories = new Map();
  let totalUsd = 0;
  let unrated = 0;
  for (const item of items) {
    byCurrency[item.currency] = (byCurrency[item.currency] ?? 0) + toMinor(item.amount, item.currency);
    const usd = usdMinor(item);
    if (usd === null) {
      unrated += 1;
      continue;
    }
    totalUsd += usd;
    categories.set(item.category, (categories.get(item.category) ?? 0) + usd);
  }
  const byCategory = [...categories]
    .map(([category, usd]) => ({ category, usd }))
    .sort((a, b) => b.usd - a.usd);
  return { count: items.length, totalUsd, unrated, byCurrency, byCategory };
}

// ---------- CSV ----------

const CSV_FIELDS = [
  'date', 'time', 'merchant', 'category', 'amount', 'currency',
  'perUsd', 'amountUsd', 'paymentMethod', 'reference', 'note',
];

function csvText(value) {
  let text = String(value ?? '');
  // A leading apostrophe stops spreadsheets running text as a formula, and stops
  // Excel rounding long reference numbers or dropping their leading zeros.
  if (/^[\s]*[=+\-@\t\r]/.test(text) || /^\d{12,}$|^0\d+$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** label(kind, code) supplies translated headers, categories and payment names. */
export function toCsv(expenses, label = (_kind, code) => code) {
  const rows = [...sortNewestFirst(expenses)].reverse().map((e) => {
    const usd = usdMinor(e);
    return [
      e.date,
      e.time,
      csvText(e.merchant),
      csvText(label('category', e.category)),
      e.amount.toFixed(CURRENCIES[e.currency].digits),
      e.currency,
      e.perUsd ?? '',
      usd === null ? '' : fromMinor(usd, 'USD').toFixed(2),
      csvText(e.paymentMethod ? label('payment', e.paymentMethod) : ''),
      csvText(e.reference),
      csvText(e.note),
    ].join(',');
  });
  const header = CSV_FIELDS.map((field) => csvText(label('header', field))).join(',');
  // The byte order mark tells Excel the file is UTF-8, so Thai and Khmer survive.
  return `\uFEFF${[header, ...rows].join('\r\n')}\r\n`;
}

// ---------- Storage ----------

function cleanSettings(raw) {
  return {
    lang: ['km', 'en', 'th'].includes(raw?.lang) ? raw.lang : 'km',
    model: typeof raw?.model === 'string' ? raw.model : '',
  };
}

export function createStore(storage) {
  function read(key) {
    try {
      return storage.getItem(key);
    } catch (error) {
      throw new StoreError('unavailable', error);
    }
  }

  function write(key, value) {
    try {
      storage.setItem(key, value);
    } catch (error) {
      const full = /quota/i.test(`${error?.name} ${error?.message}`);
      throw new StoreError(full ? 'quota' : 'unavailable', error);
    }
  }

  /** Records that fail validation are carried along untouched, never dropped. */
  function load() {
    const raw = read(KEYS.data);
    if (raw === null) return { expenses: [], unreadable: [], pending: {}, skipped: 0 };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new StoreError('corrupt', error);
    }
    if (!Array.isArray(parsed?.expenses)) throw new StoreError('corrupt');
    const expenses = [];
    const unreadable = Array.isArray(parsed.unreadable) ? [...parsed.unreadable] : [];
    for (const record of parsed.expenses) {
      const { value, errors } = cleanExpense(record);
      if (Object.keys(errors).length || value.id !== record.id) unreadable.push(record);
      else expenses.push(value);
    }
    const pending = parsed.pending && typeof parsed.pending === 'object' ? { ...parsed.pending } : {};
    return { expenses, unreadable, pending, skipped: Number(parsed.skipped) || 0 };
  }

  const writeData = (data) => write(KEYS.data, JSON.stringify({ version: 1, ...data }));

  // Every change starts from what is stored now, so a second open tab cannot
  // overwrite expenses that this one has not seen.
  function change(edit) {
    const data = load();
    const next = edit(data.expenses);
    if (cloud()) {
      // Note what the Google Sheet still has to be told, in the same write.
      const before = new Map(data.expenses.map((e) => [e.id, e]));
      for (const e of next) {
        if (before.get(e.id) !== e) data.pending[e.id] = { op: 'save', mark: newId() };
        before.delete(e.id);
      }
      for (const id of before.keys()) data.pending[id] = { op: 'delete', mark: newId() };
    }
    writeData({ ...data, expenses: next });
  }

  /** The connected Google Sheet: { url, code, syncedAt }, or null. */
  function cloud() {
    try {
      const saved = JSON.parse(read(KEYS.cloud) ?? 'null');
      return saved?.url && saved?.code ? saved : null;
    } catch (error) {
      if (error instanceof StoreError) throw error;
      return null;
    }
  }

  function erase(key) {
    try {
      storage.removeItem(key);
    } catch (error) {
      throw new StoreError('unavailable', error);
    }
  }

  function settings() {
    try {
      return cleanSettings(JSON.parse(read(KEYS.settings) ?? 'null'));
    } catch (error) {
      if (error instanceof StoreError) throw error;
      return cleanSettings(null);
    }
  }

  function rates() {
    let saved;
    try {
      saved = JSON.parse(read(KEYS.rates) ?? 'null');
    } catch (error) {
      if (error instanceof StoreError) throw error;
      return null;
    }
    const usable = RATED_CURRENCIES.every((c) => isRate(saved?.perUsd?.[c]))
      && isRealDate(saved.date) && Number.isFinite(saved.fetchedAt);
    return usable ? saved : null;
  }

  return {
    load,
    settings,

    save(expense) {
      const { value, errors } = cleanExpense(expense);
      if (Object.keys(errors).length) throw new StoreError('invalid');
      change((list) => (list.some((e) => e.id === value.id)
        ? list.map((e) => (e.id === value.id ? value : e))
        : [...list, value]));
      return value;
    },

    remove(id) {
      change((list) => list.filter((e) => e.id !== id));
    },

    /** The last rates received: { perUsd, date, fetchedAt }, or null. */
    rates,
    saveRates(next) {
      write(KEYS.rates, JSON.stringify(next));
    },

    /** Gives expenses that have no rate the latest one. Never changes a saved rate. */
    fillMissingRates() {
      const latest = rates();
      const missing = (e) => usdMinor(e) === null && currentRate(e.currency, latest) !== null;
      if (!load().expenses.some(missing)) return;
      change((list) => list.map((e) => (missing(e)
        ? { ...e, perUsd: currentRate(e.currency, latest) } : e)));
    },

    saveSettings(patch) {
      const next = cleanSettings({ ...settings(), ...patch });
      write(KEYS.settings, JSON.stringify(next));
      return next;
    },

    apiKey: () => read(KEYS.apiKey) ?? '',
    saveApiKey(key) {
      const clean = String(key).trim();
      if (!/^[\x21-\x7e]{8,400}$/.test(clean)) throw new StoreError('badKeyFormat');
      write(KEYS.apiKey, clean);
    },
    removeApiKey: () => erase(KEYS.apiKey),

    cloud,

    /** rows is what the sheet holds. Expenses it does not have yet get uploaded. */
    connectCloud({ url, code }, rows) {
      const known = new Set(rows.map((row) => row.id));
      const data = load();
      data.pending = Object.fromEntries(data.expenses.filter((e) => !known.has(e.id))
        .map((e) => [e.id, { op: 'save', mark: newId() }]));
      writeData(data);
      write(KEYS.cloud, JSON.stringify({ url, code, syncedAt: 0 }));
    },

    disconnectCloud() {
      erase(KEYS.cloud);
      writeData({ ...load(), pending: {}, skipped: 0 });
    },

    /** Changes the sheet has not confirmed yet, a few hundred at a time. */
    outgoing(limit = 300) {
      const { expenses, pending } = load();
      const byId = new Map(expenses.map((e) => [e.id, e]));
      return Object.entries(pending).slice(0, limit)
        .map(([id, { op, mark }]) => ({ id, op, mark, ...(op === 'save' && { expense: byId.get(id) }) }));
    },

    /**
     * Makes this browser's copy match the sheet, keeping changes made here since.
     * sent is the list from outgoing() that the sheet has now confirmed.
     */
    applyCloud(rows, sent) {
      const { expenses, unreadable, pending } = load();
      for (const { id, mark } of sent) if (pending[id]?.mark === mark) delete pending[id];
      const merged = new Map();
      let skipped = 0;
      for (const row of rows) {
        const { value, errors } = cleanExpense(row);
        if (Object.keys(errors).length || value.id !== row.id) skipped += 1;
        else merged.set(value.id, value);
      }
      for (const e of expenses) if (pending[e.id]?.op === 'save') merged.set(e.id, e);
      for (const [id, { op }] of Object.entries(pending)) if (op === 'delete') merged.delete(id);
      writeData({ expenses: [...merged.values()], unreadable, pending, skipped });
      write(KEYS.cloud, JSON.stringify({ ...cloud(), syncedAt: Date.now() }));
    },

    /** The API key is deliberately not part of a backup. */
    backup() {
      const { expenses, unreadable } = load();
      return JSON.stringify({
        app: 'expense-tracker',
        version: 1,
        exportedAt: new Date().toISOString(),
        expenses,
        unreadable,
      }, null, 2);
    },

    /** Adds what is missing; never replaces or deletes an existing expense. */
    restore(text) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new StoreError('badBackup', error);
      }
      if (parsed?.app !== 'expense-tracker' || !Array.isArray(parsed.expenses)) {
        throw new StoreError('badBackup');
      }
      const result = { added: 0, existing: 0, invalid: 0 };
      change((list) => {
        const known = new Set(list.map((e) => e.id));
        const added = [];
        for (const record of parsed.expenses) {
          const { value, errors } = cleanExpense(record);
          if (Object.keys(errors).length) result.invalid += 1;
          else if (known.has(value.id)) result.existing += 1;
          else {
            known.add(value.id);
            added.push(value);
            result.added += 1;
          }
        }
        return [...list, ...added];
      });
      return result;
    },

    damagedText: () => read(KEYS.data) ?? '',
    /** Moves unreadable data aside, rather than deleting it, and starts empty. */
    startFresh() {
      write(KEYS.damaged, read(KEYS.data) ?? '');
      writeData({ expenses: [], unreadable: [], pending: {}, skipped: 0 });
    },
  };
}
