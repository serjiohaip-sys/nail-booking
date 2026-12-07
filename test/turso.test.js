'use strict';
// Тот же сквозной тест, но база — «облачная» Turso. Вместо настоящей Turso поднимаем
// мини-сервер с тем же HTTP-протоколом (/v2/pipeline), который выполняет SQL в SQLite в памяти.
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const mem = new DatabaseSync(':memory:');
const enc = (v) => v === null ? { type: 'null' } : typeof v === 'number' ? (Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v }) : { type: 'text', value: String(v) };
const dec = (a) => a.type === 'null' ? null : a.type === 'integer' ? Number(a.value) : a.value;
let auth = true;
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url !== '/v2/pipeline' || req.headers.authorization !== 'Bearer test-token') { auth = false; res.writeHead(401); return res.end('unauthorized'); }
    const results = JSON.parse(body).requests.map((r) => {
      if (r.type === 'close') return { type: 'ok', response: { type: 'close' } };
      try {
        const rows = mem.prepare(r.stmt.sql).all(...(r.stmt.args || []).map(dec));
        const cols = rows[0] ? Object.keys(rows[0]).map((name) => ({ name })) : [];
        return { type: 'ok', response: { type: 'execute', result: { cols, rows: rows.map((o) => Object.values(o).map(enc)), affected_row_count: 0 } } };
      } catch (e) { return { type: 'error', error: { message: e.message, code: 'SQLITE_ERROR' } }; }
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ baton: null, base_url: null, results }));
  });
});
mock.listen(0);
process.env.NB_TEST_TURSO = '1';
process.env.TURSO_DATABASE_URL = 'http://127.0.0.1:' + mock.address().port;
process.env.TURSO_AUTH_TOKEN = 'test-token';

const test = require('node:test');
const assert = require('node:assert/strict');
test.after(() => mock.close());
require('./api.test.js');
test('сервер действительно работал через протокол Turso', () => {
  assert.equal(require('../server').db.kind, 'turso');
  assert.equal(auth, true);
  assert.ok(mem.prepare('SELECT COUNT(*) AS n FROM bookings').get().n > 0);
});
