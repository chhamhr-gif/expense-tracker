/**
 * Stores the expense tracker's data in the Google Sheet this script belongs to.
 *
 * 1. Run setup() once. It prepares the "Expenses" tab and logs a connection code.
 * 2. Deploy as a web app: execute as "Me", access "Anyone".
 * 3. Enter the web app address and the code in the app's Settings.
 *
 * Anyone can reach the address, so every request must carry the code.
 * Run newCode() to lock out every device and get a fresh code.
 *
 * Google asks for access to all your spreadsheets, because a web app may only
 * open a sheet by its ID. This script opens just the one setup() was run in.
 */

const TAB = 'Expenses';
const MAX_CHANGES = 500;

// field in the app, header in the sheet, cell format
const COLUMNS = [
  ['id', 'ID', '@'],
  ['date', 'Date', '@'],
  ['time', 'Time', '@'],
  ['merchant', 'Shop or recipient', '@'],
  ['category', 'Category', '@'],
  ['amount', 'Amount', '#,##0.##'],
  ['currency', 'Currency', '@'],
  ['perUsd', 'Rate per 1 USD', '#,##0.######'],
  ['amountUsd', 'Amount (USD)', '$#,##0.00'],
  ['paymentMethod', 'Paid with', '@'],
  ['reference', 'Reference number', '@'],
  ['note', 'Note', '@'],
  ['source', 'Source', '@'],
  ['createdAt', 'Created (UTC)', '@'],
];
const FIELDS = COLUMNS.map((c) => c[0]);
const HEADERS = COLUMNS.map((c) => c[1]);
const FORMATS = COLUMNS.map((c) => c[2]);
const at = (field) => FIELDS.indexOf(field);

const LISTS = {
  category: ['food', 'transport', 'shopping', 'bills', 'housing', 'health', 'education', 'entertainment', 'transfer', 'other'],
  currency: ['USD', 'KHR', 'THB'],
  paymentMethod: ['cash', 'transfer', 'card', 'ewallet', 'other'],
};

// ---------- Run these by hand ----------

/** Safe to run again: it never clears existing expenses or changes the code. */
function setup() {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = book.getSheetByName(TAB);
  if (!sheet) {
    sheet = book.insertSheet(TAB, 0);
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS])
      .setFontWeight('bold').setBackground('#2b4593').setFontColor('#ffffff');
    sheet.setFrozenRows(1);
    const rows = sheet.getMaxRows() - 1;
    FORMATS.forEach((format, i) => sheet.getRange(2, i + 1, rows, 1).setNumberFormat(format));
    Object.keys(LISTS).forEach((field) => {
      const rule = SpreadsheetApp.newDataValidation().requireValueInList(LISTS[field], true).build();
      sheet.getRange(2, at(field) + 1, rows, 1).setDataValidation(rule);
    });
    sheet.setColumnWidth(at('merchant') + 1, 220);
    sheet.setColumnWidth(at('note') + 1, 260);
  }
  checkHeaders(sheet);
  const properties = PropertiesService.getScriptProperties();
  properties.setProperty('sheetId', book.getId());
  if (!properties.getProperty('code')) properties.setProperty('code', makeCode());
  console.log('Connection code: ' + properties.getProperty('code'));
}

/** Replaces the code. Every connected device must then enter the new one. */
function newCode() {
  PropertiesService.getScriptProperties().setProperty('code', makeCode());
  console.log('New connection code: ' + PropertiesService.getScriptProperties().getProperty('code'));
}

function makeCode() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
}

// ---------- Requests from the app ----------

/** The "active" spreadsheet does not exist while running as a web app. */
function openBook() {
  return SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('sheetId'));
}

/** Opening the address in a browser only shows that the deployment works. */
function doGet() {
  return ContentService.createTextOutput('The expense tracker script is running.');
}

function doPost(event) {
  let request;
  try {
    request = JSON.parse(event.postData.contents);
  } catch (error) {
    return reply({ error: 'request' });
  }
  const code = PropertiesService.getScriptProperties().getProperty('code');
  if (!code || !request || request.code !== code) return reply({ error: 'code' });
  if (!Array.isArray(request.changes) || request.changes.length > MAX_CHANGES) return reply({ error: 'request' });

  // One device at a time, so two saves cannot write to the same row.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return reply({ error: 'busy' });
  try {
    const book = openBook();
    const sheet = book.getSheetByName(TAB);
    if (!sheet) return reply({ error: 'sheet' });
    checkHeaders(sheet);
    fillIds(sheet);
    applyChanges(sheet, request.changes);
    SpreadsheetApp.flush();
    return reply({ expenses: readExpenses(sheet, book.getSpreadsheetTimeZone()) });
  } catch (error) {
    console.error(error);
    return reply({ error: error.message === 'headers' ? 'sheet' : 'server' });
  } finally {
    lock.releaseLock();
  }
}

function reply(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- The sheet ----------

function checkHeaders(sheet) {
  const found = sheet.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  if (HEADERS.some((header, i) => found[i] !== header)) throw new Error('headers');
}

function readRows(sheet) {
  const count = sheet.getLastRow() - 1;
  return count > 0 ? sheet.getRange(2, 1, count, HEADERS.length).getValues() : [];
}

const isFilled = (row) => row.some((cell, i) => cell !== '' && i !== at('amountUsd'));

/** Rows typed or copied by hand get an ID of their own. */
function fillIds(sheet) {
  const seen = {};
  readRows(sheet).forEach((row, i) => {
    if (!isFilled(row)) return;
    const id = String(row[0]);
    if (/^[\w-]{1,64}$/.test(id) && !seen[id]) {
      seen[id] = true;
      return;
    }
    const fresh = Utilities.getUuid();
    seen[fresh] = true;
    sheet.getRange(i + 2, 1).setNumberFormat('@').setValue(fresh);
    if (row[at('createdAt')] === '') {
      sheet.getRange(i + 2, at('createdAt') + 1).setNumberFormat('@').setValue(new Date().toISOString());
    }
    writeUsdFormula(sheet, i + 2, 1);
  });
}

function applyChanges(sheet, changes) {
  const latest = {};
  changes.forEach((change) => {
    const id = String(change && change.id);
    if (/^[\w-]{1,64}$/.test(id)) latest[id] = change;
  });

  const rowOf = {};
  readRows(sheet).forEach((row, i) => { if (row[0] !== '') rowOf[row[0]] = i + 2; });

  const added = [];
  const removed = [];
  Object.keys(latest).forEach((id) => {
    const change = latest[id];
    if (change.op === 'delete') {
      if (rowOf[id]) removed.push(rowOf[id]);
    } else if (change.op === 'save' && change.expense) {
      const row = toRow(id, change.expense);
      if (rowOf[id]) writeRows(sheet, rowOf[id], [row]);
      else added.push(row);
    }
  });

  if (added.length) {
    const start = sheet.getLastRow() + 1;
    const missing = start + added.length - 1 - sheet.getMaxRows();
    if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing);
    writeRows(sheet, start, added);
  }
  // From the bottom up, so the remaining row numbers stay right.
  removed.sort((a, b) => b - a).forEach((row) => {
    if (sheet.getMaxRows() === 2) sheet.insertRowAfter(2); // the last unfrozen row cannot go
    sheet.deleteRow(row);
  });
}

function writeRows(sheet, start, rows) {
  sheet.getRange(start, 1, rows.length, HEADERS.length)
    .setNumberFormats(rows.map(() => FORMATS))
    .setValues(rows);
  writeUsdFormula(sheet, start, rows.length);
}

function writeUsdFormula(sheet, start, count) {
  const back = (field) => 'RC[' + (at(field) - at('amountUsd')) + ']';
  sheet.getRange(start, at('amountUsd') + 1, count, 1).setFormulaR1C1(
    '=IF(N(' + back('perUsd') + ')=0,"",ROUND(' + back('amount') + '/' + back('perUsd') + ',2))',
  );
}

function toRow(id, expense) {
  const number = (value) => (typeof value === 'number' && isFinite(value) ? value : '');
  return FIELDS.map((field) => {
    if (field === 'id') return id;
    if (field === 'amount' || field === 'perUsd') return number(expense[field]);
    if (field === 'amountUsd') return '';
    if (field === 'createdAt') return new Date(number(expense.createdAt) || Date.now()).toISOString();
    return plainText(expense[field]);
  });
}

/** A leading apostrophe stops the sheet running text as a formula. */
function plainText(value) {
  const text = String(value === null || value === undefined ? '' : value).slice(0, 500);
  return /^[=+\-@']/.test(text) ? "'" + text : text;
}

function readExpenses(sheet, zone) {
  return readRows(sheet).filter(isFilled).map((row) => {
    const expense = {};
    FIELDS.forEach((field, i) => {
      let value = row[i];
      if (value instanceof Date) { // typed by hand and turned into a date
        value = Utilities.formatDate(value, zone, field === 'time' ? 'HH:mm' : 'yyyy-MM-dd');
      }
      if (typeof value === 'string') value = value.replace(/^'(?=[=+\-@'])/, '');
      if (field === 'createdAt') value = Date.parse(value) || 0;
      if (field !== 'amountUsd') expense[field] = value;
    });
    return expense;
  });
}
