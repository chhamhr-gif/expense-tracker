// Daily exchange rates. The request carries no information about the user.
// The service is free without a key, but the app must show its credit link.

import { RATED_CURRENCIES } from './store.js';

const ENDPOINT = 'https://open.er-api.com/v6/latest/USD';
export const CREDIT = { text: 'Rates By Exchange Rate API', url: 'https://www.exchangerate-api.com' };

const HOUR = 3_600_000;

/** Rates change once a day; checking every 12 hours never misses one for long. */
export function isStale(rates, now = Date.now()) {
  return !rates || now - rates.fetchedAt > 12 * HOUR || rates.fetchedAt > now;
}

/** The service asks for no more than one request an hour. */
export const mayAskAgain = (rates, now = Date.now()) => !rates
  || now - rates.fetchedAt > HOUR || rates.fetchedAt > now;

export function readRates(body, now = Date.now()) {
  if (body?.result !== 'success' || body.base_code !== 'USD') throw new Error('Unexpected rate reply');
  const perUsd = {};
  for (const currency of RATED_CURRENCIES) {
    const rate = body.rates?.[currency];
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) throw new Error(`No rate for ${currency}`);
    perUsd[currency] = rate;
  }
  const updated = new Date(body.time_last_update_unix * 1000);
  return { perUsd, date: updated.toISOString().slice(0, 10), fetchedAt: now };
}

export async function fetchRates() {
  const response = await fetch(ENDPOINT, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Rate service replied ${response.status}`);
  return readRates(await response.json());
}
