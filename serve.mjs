// Local preview: node serve.mjs, then open the address it prints.
// Serves docs/ under the same path GitHub Pages uses, to this computer only.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), 'docs');
const BASE = '/expense-tracker/';
const PORT = Number(process.env.PORT) || 5173;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

createServer(async (request, response) => {
  const send = (status, body = '', headers = {}) => response
    .writeHead(status, { 'Cache-Control': 'no-store', ...headers }).end(body);
  try {
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    if (!path.startsWith(BASE)) return send(302, '', { Location: BASE });
    const file = join(ROOT, path.slice(BASE.length) || 'index.html');
    if (!file.startsWith(ROOT + sep)) return send(404, 'Not found');
    return send(200, await readFile(file), { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
  } catch {
    return send(404, 'Not found');
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`http://localhost:${PORT}${BASE}`);
});
