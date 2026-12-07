'use strict';
// Сквозной тест API: расписание → запись нового клиента с предоплатой → постоянный клиент без предоплаты.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-'));
process.env.ADMIN_PASSWORD = 'test-pass';
for (const k of ['WHATSAPP_PHONE', 'CALLMEBOT_APIKEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) delete process.env[k];
const { server } = require('../server');

let base, cookie = '';
const call = async (method, p, body, auth) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json(), headers: r.headers };
};
const pad = (n) => String(n).padStart(2, '0');
const d = new Date(Date.now() + 3 * 864e5);
const DAY = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

test.before(() => new Promise((ok) => server.listen(0, () => { base = 'http://127.0.0.1:' + server.address().port; ok(); })));
test.after(() => server.close());

test('кабинет закрыт без пароля и открывается с паролем', async () => {
  assert.equal((await call('GET', '/api/admin/state')).status, 401);
  assert.equal((await call('POST', '/api/admin/login', { password: 'wrong' })).status, 401);
  const r = await call('POST', '/api/admin/login', { password: 'test-pass' });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('GET', '/api/admin/state', null, true)).status, 200);
});

test('мастер открывает окна, клиент их видит', async () => {
  assert.equal((await call('PUT', `/api/admin/days/${DAY}`, { times: ['12:00', '10:00', 'bad'] }, true)).status, 200);
  const pub = await call('GET', '/api/public');
  assert.deepEqual(pub.body.free[DAY], ['10:00', '12:00']);
  assert.equal(pub.body.settings.master, 'Татьяна Першина');
  assert.equal(pub.body.settings.kaspiQr, undefined);
});

let first;
test('новый клиент: предоплата 50%, время занято, повторная запись на то же время отклоняется', async () => {
  const c = await call('POST', '/api/client', { phone: '+7 701 111 22 33' });
  assert.equal(c.body.prepay, true);
  const r = await call('POST', '/api/bookings', { serviceId: 's2', date: DAY, time: '10:00', name: 'Айгерим', phone: '+7 701 111 22 33' });
  assert.equal(r.status, 201);
  assert.equal(r.body.booking.total, 9000);
  assert.equal(r.body.booking.deposit, 4500);
  assert.equal(r.body.booking.payStatus, 'pending');
  first = r.body;
  assert.deepEqual((await call('GET', '/api/public')).body.free[DAY], ['12:00']);
  const dup = await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '10:00', name: 'Другая', phone: '+7 702 000 00 00' });
  assert.equal(dup.status, 409);
});

test('оплата: чужой токен не подходит, свой — отмечает оплату', async () => {
  assert.equal((await call('POST', `/api/bookings/${first.booking.id}/paid`, { token: 'x'.repeat(32) })).status, 404);
  const r = await call('POST', `/api/bookings/${first.booking.id}/paid`, { token: first.token });
  assert.equal(r.status, 200);
  assert.equal(r.body.booking.payStatus, 'claimed');
});

test('после визита клиент становится постоянным и платит на месте', async () => {
  assert.equal((await call('PATCH', `/api/admin/bookings/${first.booking.id}`, { status: 'done', payStatus: 'paid' }, true)).status, 200);
  const c = await call('POST', '/api/client', { phone: '87011112233' });
  assert.equal(c.body.visits, 1);
  assert.equal(c.body.prepay, false);
  const r = await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '12:00', name: 'Айгерим', phone: '87011112233' });
  assert.equal(r.status, 201);
  assert.equal(r.body.booking.deposit, 0);
  assert.equal(r.body.pay, null);
});

test('скидка со статуса «Постоянный+» считается на сервере', async () => {
  const st = (await call('GET', '/api/admin/state', null, true)).body;
  await call('PUT', '/api/admin/settings', { ...st.settings, silverFrom: 1, silverPct: 5 }, true);
  await call('PUT', `/api/admin/days/${DAY}`, { times: ['10:00', '12:00', '15:00'] }, true);
  const r = await call('POST', '/api/bookings', { serviceId: 's2', date: DAY, time: '15:00', name: 'Айгерим', phone: '+77011112233' });
  assert.equal(r.body.booking.total, 8550);
  assert.equal(r.body.booking.discount, 5);
});

test('плохие данные отклоняются', async () => {
  assert.equal((await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '25:00', name: 'X', phone: '+77010000000' })).status, 400);
  assert.equal((await call('POST', '/api/bookings', { serviceId: 'nope', date: DAY, time: '12:00', name: 'X', phone: '+77010000000' })).status, 400);
  assert.equal((await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '12:00', name: '', phone: '+77010000000' })).status, 400);
});
