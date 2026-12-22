// Talks to the Google Apps Script that keeps expenses in a Google Sheet.

import { StoreError } from './store.js';

export const isCloudUrl = (url) => /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url);

const FAILURES = { code: 'cloudCode', sheet: 'cloudSheet', busy: 'cloudBusy' };

/** Sends changes and resolves to every expense now in the sheet. */
export async function exchange({ url, code }, changes = [], timeoutMs = 45_000) {
  let response;
  let body;
  try {
    response = await fetch(url, {
      method: 'POST',
      // Plain text on purpose: Apps Script cannot answer the permission check
      // that browsers send first for JSON.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ code, changes }),
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = JSON.parse(await response.text());
  } catch (error) {
    throw new StoreError(error instanceof SyntaxError ? 'cloudReply' : 'cloudReach', error);
  }
  if (body?.error) throw new StoreError(FAILURES[body.error] ?? 'cloudReply');
  if (!Array.isArray(body?.expenses)) throw new StoreError('cloudReply');
  return body.expenses;
}
