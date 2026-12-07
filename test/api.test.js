'use strict';
// Сквозной тест API: расписание → запись нового клиента с предоплатой → постоянный клиент без предоплаты.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-'));
process.env.ADMIN_PASSWORD = 'test-pass';
process.env.BOOKING_LIMIT = '1000';
if (!process.env.NB_TEST_TURSO) delete process.env.TURSO_DATABASE_URL;
for (const k of ['WHATSAPP_PHONE', 'CALLMEBOT_APIKEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) delete process.env[k];
const { server, ready } = require('../server');

let base, cookie = '';
const call = async (method, p, body, auth) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json(), headers: r.headers };
};
const pad = (n) => String(n).padStart(2, '0');
const d = new Date(Date.now() + 3 * 864e5);
const DAY = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

test.before(async () => { await ready; }); test.before(() => new Promise((ok) => server.listen(0, () => { base = 'http://127.0.0.1:' + server.address().port; ok(); })));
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

test('клиент отменяет свою запись по токену, время освобождается', async () => {
  await call('PUT', `/api/admin/days/${DAY}`, { times: ['10:00', '12:00', '15:00', '18:00'] }, true);
  const r = await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '18:00', name: 'Дана', phone: '+77055554433' });
  assert.equal((await call('POST', `/api/bookings/${r.body.booking.id}/cancel`, { token: 'y'.repeat(32) })).status, 404);
  const st = await call('POST', `/api/bookings/${r.body.booking.id}/status`, { token: r.body.token });
  assert.equal(st.body.booking.status, 'booked');
  const c = await call('POST', `/api/bookings/${r.body.booking.id}/cancel`, { token: r.body.token });
  assert.equal(c.body.booking.status, 'cancelled');
  assert.ok((await call('GET', '/api/public')).body.free[DAY].includes('18:00'));
});

test('неоплаченная бронь снимается по таймеру', async () => {
  const { db, housekeeping } = require('../server');
  const r = await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '18:00', name: 'Новая', phone: '+77060000001' });
  assert.equal(r.body.booking.payStatus, 'pending');
  await db.run('UPDATE bookings SET expires_at=? WHERE id=?', ['2000-01-01T00:00:00.000Z', r.body.booking.id]);
  await housekeeping();
  assert.equal((await db.all('SELECT status FROM bookings WHERE id=?', [r.body.booking.id]))[0].status, 'cancelled');
});

test('напоминание клиенту в WhatsApp за 5 часов до записи', async () => {
  const { db, remindClients } = require('../server');
  const sent = [];
  const gw = require('node:http').createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { sent.push({ url: req.url, ...JSON.parse(b) }); res.end('{"idMessage":"1"}'); });
  });
  await new Promise((ok) => gw.listen(0, ok));
  Object.assign(process.env, { GREENAPI_ID: '1101', GREENAPI_TOKEN: 'tok', GREENAPI_URL: 'http://127.0.0.1:' + gw.address().port });
  const at = (h) => { const t = new Date(Date.now() + h * 36e5); return [`${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`, pad(t.getHours()) + ':' + pad(t.getMinutes())]; };
  const ins = (id, [date, time], createdH, pay = 'none') => db.run(`INSERT INTO bookings (id,token,date,time,service,name,phone,phone_key,status,pay_status,created_at) VALUES (?,?,?,?,?,?,?,?,'booked',?,?)`,
    [id, 't'.repeat(32), date, time, 'Маникюр', 'Сауле', '+7 701 999 88 77', '7019998877', pay, new Date(Date.now() - createdH * 36e5).toISOString()]);
  await ins('a00000000001', at(3), 48);        // через 3 часа, записалась 2 дня назад → напомнить
  await ins('a00000000002', at(9), 48);        // ещё рано
  await ins('a00000000003', at(2), 0.5);       // записалась полчаса назад → не напоминаем
  await ins('a00000000004', at(4), 48, 'pending'); // ждёт предоплату
  await remindClients(); await remindClients();
  gw.close();
  for (const k of ['GREENAPI_ID', 'GREENAPI_TOKEN', 'GREENAPI_URL']) delete process.env[k];
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, '/waInstance1101/sendMessage/tok');
  assert.equal(sent[0].chatId, '77019998877@c.us');
  assert.match(sent[0].message, /Сауле.*Маникюр/);
  const r = await db.all(`SELECT id, reminded_at FROM bookings WHERE id LIKE 'a0000000000%' ORDER BY id`);
  assert.deepEqual(r.map((x) => !!x.reminded_at), [true, false, true, false]);
  await db.run(`UPDATE bookings SET status='cancelled' WHERE id LIKE 'a0000000000%'`);
});

test('кнопка «Напомнить» в кабинете', async () => {
  const st = (await call('GET', '/api/admin/state', null, true)).body;
  const b = st.bookings.find((x) => x.status === 'booked' && x.date >= DAY);
  assert.match(b.remind_text, /Напоминаем о записи/);
  assert.equal(st.notify.autoRemind, false);
  assert.equal((await call('POST', `/api/admin/bookings/${b.id}/remind`)).status, 401);
  const r = await call('POST', `/api/admin/bookings/${b.id}/remind`, null, true);
  assert.deepEqual(r.body, { ok: true, sent: false });
  const after = (await call('GET', '/api/admin/state', null, true)).body.bookings.find((x) => x.id === b.id);
  assert.ok(after.reminded_at);
});

test('мастер записывает клиента вручную и скачивает копию базы', async () => {
  assert.equal((await call('POST', '/api/admin/bookings', { date: DAY, time: '19:30', name: 'По звонку', phone: '+77070000002', serviceId: 's1' })).status, 401);
  assert.equal((await call('POST', '/api/admin/bookings', { date: DAY, time: '19:30', name: 'По звонку', phone: '+77070000002', serviceId: 's1' }, true)).status, 201);
  assert.equal((await call('POST', '/api/admin/bookings', { date: DAY, time: '19:30', name: 'Дубль', phone: '+77070000003', serviceId: 's1' }, true)).status, 409);
  const ex = await call('GET', '/api/admin/export', null, true);
  assert.ok(ex.body.bookings.some((b) => b.name === 'По звонку'));
  assert.ok(ex.body.bookings.every((b) => b.token === undefined));
  assert.equal(await (await fetch(base + '/healthz')).text(), 'ok');
});

test('плохие данные отклоняются', async () => {
  assert.equal((await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '25:00', name: 'X', phone: '+77010000000' })).status, 400);
  assert.equal((await call('POST', '/api/bookings', { serviceId: 'nope', date: DAY, time: '12:00', name: 'X', phone: '+77010000000' })).status, 400);
  assert.equal((await call('POST', '/api/bookings', { serviceId: 's1', date: DAY, time: '12:00', name: '', phone: '+77010000000' })).status, 400);
});
