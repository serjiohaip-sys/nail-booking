// Сайт записи к nail-мастеру: API + статика + уведомления. Без внешних зависимостей (Node >= 22.5).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('nb:' + ADMIN_PASSWORD).digest('hex');
const PAY_WINDOW_MIN = Number(process.env.PAY_WINDOW_MIN || 30);
const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- уведомления мастеру ----------
// WhatsApp через CallMeBot (бесплатно, на свой номер): WHATSAPP_PHONE + CALLMEBOT_APIKEY
// Telegram (запасной канал): TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
const channels = () => ({
  whatsapp: !!(process.env.WHATSAPP_PHONE && process.env.CALLMEBOT_APIKEY),
  telegram: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
});
async function notifyMaster(text) {
  const out = {}, jobs = [];
  if (channels().whatsapp) {
    const u = 'https://api.callmebot.com/whatsapp.php?phone=' + encodeURIComponent(process.env.WHATSAPP_PHONE.replace(/[^\d+]/g, '')) +
      '&text=' + encodeURIComponent(text) + '&apikey=' + encodeURIComponent(process.env.CALLMEBOT_APIKEY);
    jobs.push(fetch(u, { signal: AbortSignal.timeout(15000) }).then(async (r) => { out.whatsapp = r.ok && !/error/i.test(await r.text()); }).catch(() => { out.whatsapp = false; }));
  }
  if (channels().telegram) {
    jobs.push(fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text }),
    }).then((r) => { out.telegram = r.ok; }).catch(() => { out.telegram = false; }));
  }
  await Promise.all(jobs);
  if (!jobs.length) console.log('[уведомление, каналы не настроены]\n' + text);
  else if (Object.values(out).includes(false)) console.error('Уведомление не доставлено:', out);
  return out;
}

// ---------- база ----------
if (!ADMIN_PASSWORD) console.warn('ВНИМАНИЕ: ADMIN_PASSWORD не задан — вход в кабинет мастера отключён.');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'booking.sqlite'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id=1), json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS days (date TEXT PRIMARY KEY, times TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY, token TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
  service_id TEXT, service TEXT, price INTEGER, discount INTEGER, total INTEGER, deposit INTEGER,
  name TEXT NOT NULL, phone TEXT NOT NULL, phone_key TEXT NOT NULL, comment TEXT,
  status TEXT NOT NULL DEFAULT 'booked', pay_status TEXT NOT NULL DEFAULT 'none',
  expires_at TEXT, created_at TEXT NOT NULL, cancel_reason TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS slot_taken ON bookings(date, time) WHERE status = 'booked';
CREATE INDEX IF NOT EXISTS by_phone ON bookings(phone_key);
`);

const DEFAULTS = {
  master: 'Татьяна Першина', title: 'Маникюр и педикюр', city: '', address: '', instagram: '', whatsapp: '',
  deposit: 50, regularFrom: 1, silverFrom: 5, silverPct: 5, goldFrom: 10, goldPct: 10,
  template: ['10:00', '12:30', '15:00', '17:30'],
  kaspiPhone: '', kaspiName: '', kaspiLink: '', kaspiQr: '',
  services: [
    { id: 's1', name: 'Маникюр классический', price: 6000, dur: 60 },
    { id: 's2', name: 'Маникюр + гель-лак', price: 9000, dur: 120 },
    { id: 's3', name: 'Наращивание ногтей', price: 15000, dur: 180 },
    { id: 's4', name: 'Педикюр с покрытием', price: 11000, dur: 120 },
    { id: 's5', name: 'Снятие и уход', price: 3000, dur: 40 },
  ],
};
const getSettings = () => {
  const r = db.prepare('SELECT json FROM settings WHERE id=1').get();
  return { ...DEFAULTS, ...(r ? JSON.parse(r.json) : {}) };
};
const saveSettings = (s) => db.prepare('INSERT INTO settings(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(JSON.stringify(s));

// ---------- helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const nowHM = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const tg = (n) => Math.round(n).toLocaleString('ru-RU') + ' ₸';
const putDay = (date, times) => {
  const t = [...new Set((times || []).filter(isTime))].sort();
  if (t.length) db.prepare('INSERT INTO days(date,times) VALUES(?,?) ON CONFLICT(date) DO UPDATE SET times=excluded.times').run(date, JSON.stringify(t));
  else db.prepare('DELETE FROM days WHERE date=?').run(date);
};

db.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
const metaGet = (k) => db.prepare('SELECT v FROM meta WHERE k=?').get(k)?.v;
const metaSet = (k, v) => db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
const adminLink = () => (SITE_URL ? `\n${SITE_URL}/#admin` : '');

function expireUnpaid() {
  const rows = db.prepare(`SELECT * FROM bookings WHERE status='booked' AND pay_status='pending' AND expires_at < ?`).all(new Date().toISOString());
  for (const b of rows) {
    db.prepare(`UPDATE bookings SET status='cancelled', cancel_reason='unpaid' WHERE id=?`).run(b.id);
    notifyMaster(`⌛ Предоплата не поступила — время освобождено\n${b.name}, ${b.phone}\n${b.date} в ${b.time}, ${b.service}`);
  }
}
// Каждую минуту: снимаем неоплаченные брони и раз в день присылаем мастеру сводку на сегодня.
const DIGEST_HOUR = Number(process.env.DIGEST_HOUR ?? 9);
function dailyDigest() {
  const now = new Date(), day = ymd(now);
  if (DIGEST_HOUR < 0 || now.getHours() < DIGEST_HOUR || metaGet('digest') === day) return;
  metaSet('digest', day);
  const rows = db.prepare(`SELECT * FROM bookings WHERE status='booked' AND date=? ORDER BY time`).all(day);
  if (!rows.length) return;
  notifyMaster(`☀️ Записи на сегодня (${rows.length}):\n` + rows.map((b) => `${b.time} — ${b.name}, ${b.service}, ${b.phone}` +
    (b.pay_status === 'claimed' ? ' (проверьте предоплату)' : b.pay_status === 'paid' ? ' (предоплата получена)' : '')).join('\n') + adminLink());
}
function housekeeping() { try { expireUnpaid(); dailyDigest(); } catch (e) { console.error('housekeeping', e); } }
function freeSlots() {
  expireUnpaid();
  const today = ymd(new Date()), hm = nowHM(), taken = new Set();
  for (const r of db.prepare(`SELECT date,time FROM bookings WHERE status='booked' AND date>=?`).all(today)) taken.add(r.date + ' ' + r.time);
  const out = {};
  for (const r of db.prepare('SELECT date,times FROM days WHERE date>=? ORDER BY date').all(today)) {
    const t = JSON.parse(r.times).filter((x) => !taken.has(r.date + ' ' + x) && (r.date > today || x > hm));
    if (t.length) out[r.date] = t;
  }
  return out;
}
function clientInfo(key, s) {
  const r = db.prepare(`SELECT SUM(status='done') AS visits FROM bookings WHERE phone_key=?`).get(key) || {};
  const visits = Number(r.visits || 0);
  let tier = { code: 'new', label: 'Новый клиент', pct: 0 };
  if (visits >= s.goldFrom) tier = { code: 'gold', label: 'VIP-клиент', pct: s.goldPct };
  else if (visits >= s.silverFrom) tier = { code: 'silver', label: 'Постоянный+', pct: s.silverPct };
  else if (visits >= s.regularFrom) tier = { code: 'regular', label: 'Постоянный клиент', pct: 0 };
  return { visits, tier, prepay: visits < s.regularFrom };
}
const publicSettings = ({ kaspiQr, ...rest }) => rest; // QR и реквизиты отдаём только после записи
const payInfo = (s) => ({ kaspiPhone: s.kaspiPhone, kaspiName: s.kaspiName, kaspiLink: s.kaspiLink, kaspiQr: s.kaspiQr });
const bookingPublic = (b) => ({ id: b.id, date: b.date, time: b.time, service: b.service, total: b.total, deposit: b.deposit,
  discount: b.discount, status: b.status, payStatus: b.pay_status, expiresAt: b.expires_at, name: b.name });

// ---------- сессия мастера ----------
const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const makeSession = () => { const exp = String(Date.now() + 30 * 864e5); return exp + '.' + sign(exp); };
function isAdmin(req) {
  const m = /(?:^|;\s*)nb_admin=([^;]+)/.exec(req.headers.cookie || '');
  if (!m || !ADMIN_PASSWORD) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const pwOk = (p) => !!ADMIN_PASSWORD && crypto.timingSafeEqual(sha(p), sha(ADMIN_PASSWORD));

// ---------- ограничение частоты ----------
const hits = new Map();
function limited(req, key, max, windowMs) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const k = key + ip, now = Date.now(), arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > max;
}

// ---------- http ----------
const send = (res, code, obj, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const readBody = (req) => new Promise((ok, fail) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > 1.5e6) { fail(new Error('too big')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { fail(new Error('bad json')); } });
  req.on('error', fail);
});
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };
function serveStatic(res, pathname) {
  let p = path.normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, '');
  if (!p || p.endsWith('/')) p += 'index.html';
  const file = path.join(PUBLIC_DIR, p);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, d2) => { res.writeHead(e2 ? 404 : 200, { 'Content-Type': MIME['.html'] }); res.end(d2 || 'Not found'); });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': file.endsWith('.html') ? 'no-cache' : 'public, max-age=3600' });
    res.end(data);
  });
}

async function api(req, res, url) {
  const p = url.pathname, m = req.method, s = getSettings();
  let mm;

  if (p === '/api/public' && m === 'GET') return send(res, 200, { settings: publicSettings(s), free: freeSlots() });

  if (p === '/api/client' && m === 'POST') {
    if (limited(req, 'c', 60, 6e5)) return send(res, 429, { error: 'Слишком много запросов, попробуйте позже' });
    const key = phoneKey((await readBody(req)).phone);
    if (key.length !== 10) return send(res, 400, { error: 'Неверный телефон' });
    const c = clientInfo(key, s);
    return send(res, 200, { visits: c.visits, tier: c.tier, prepay: c.prepay });
  }

  if (p === '/api/bookings' && m === 'POST') {
    if (limited(req, 'b', Number(process.env.BOOKING_LIMIT || 30), 36e5)) return send(res, 429, { error: 'Слишком много записей с этого устройства. Напишите мастеру напрямую.' });
    const b = await readBody(req);
    const name = clean(b.name, 60), phone = clean(b.phone, 30), key = phoneKey(phone), comment = clean(b.comment, 300);
    const svc = s.services.find((x) => x.id === b.serviceId);
    if (!name || key.length !== 10 || !svc || !isDate(b.date) || !isTime(b.time)) return send(res, 400, { error: 'Проверьте данные записи' });
    if (!(freeSlots()[b.date] || []).includes(b.time)) return send(res, 409, { error: 'Это время уже заняли — выберите другое' });
    const c = clientInfo(key, s);
    const total = Math.round(svc.price * (100 - c.tier.pct) / 100);
    const deposit = c.prepay && s.deposit > 0 ? Math.round(total * s.deposit / 100) : 0;
    const row = { id: crypto.randomBytes(6).toString('hex'), token: crypto.randomBytes(16).toString('hex'), date: b.date, time: b.time,
      service_id: svc.id, service: svc.name, price: svc.price, discount: c.tier.pct, total, deposit, name, phone, phone_key: key, comment,
      status: 'booked', pay_status: deposit ? 'pending' : 'none',
      expires_at: deposit ? new Date(Date.now() + PAY_WINDOW_MIN * 6e4).toISOString() : null, created_at: new Date().toISOString() };
    try {
      db.prepare(`INSERT INTO bookings (id,token,date,time,service_id,service,price,discount,total,deposit,name,phone,phone_key,comment,status,pay_status,expires_at,created_at)
        VALUES (:id,:token,:date,:time,:service_id,:service,:price,:discount,:total,:deposit,:name,:phone,:phone_key,:comment,:status,:pay_status,:expires_at,:created_at)`).run(row);
    } catch { return send(res, 409, { error: 'Это время уже заняли — выберите другое' }); }
    notifyMaster(`💅 Новая запись\n${name}, ${phone}\n${svc.name}\n${b.date} в ${b.time}\nСумма: ${tg(total)}${c.tier.pct ? ` (скидка ${c.tier.pct}%)` : ''}\n` +
      (deposit ? `Новый клиент — ждём предоплату ${tg(deposit)} (${PAY_WINDOW_MIN} мин)` : `${c.tier.label}, визитов: ${c.visits}. Оплата на месте`) +
      (comment ? `\nКомментарий: ${comment}` : '') + (SITE_URL ? `\n${SITE_URL}/#admin` : ''));
    return send(res, 201, { booking: bookingPublic(row), token: row.token, pay: deposit ? payInfo(s) : null });
  }

  if ((mm = /^\/api\/bookings\/([a-f0-9]{12})\/paid$/.exec(p)) && m === 'POST') {
    const { token } = await readBody(req);
    const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(mm[1]);
    if (!b || typeof token !== 'string' || token.length !== b.token.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(b.token))) return send(res, 404, { error: 'Запись не найдена' });
    expireUnpaid();
    const cur = db.prepare('SELECT * FROM bookings WHERE id=?').get(b.id);
    if (cur.status !== 'booked') return send(res, 409, { error: 'Время на оплату истекло — запишитесь заново' });
    if (cur.pay_status === 'pending') {
      db.prepare(`UPDATE bookings SET pay_status='claimed', expires_at=NULL WHERE id=?`).run(cur.id);
      notifyMaster(`💳 Клиент сообщил об оплате\n${cur.name}, ${cur.phone}\n${cur.date} в ${cur.time}\nПредоплата: ${tg(cur.deposit)}. Проверьте поступление в Kaspi и подтвердите в кабинете.` + (SITE_URL ? `\n${SITE_URL}/#admin` : ''));
    }
    return send(res, 200, { booking: bookingPublic({ ...cur, pay_status: cur.pay_status === 'pending' ? 'claimed' : cur.pay_status }) });
  }

  const byToken = async () => {
    const { token } = await readBody(req);
    const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(mm[1]);
    if (!b || typeof token !== 'string' || token.length !== b.token.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(b.token))) return null;
    return b;
  };
  if ((mm = /^\/api\/bookings\/([a-f0-9]{12})\/status$/.exec(p)) && m === 'POST') {
    expireUnpaid();
    const b = await byToken();
    return b ? send(res, 200, { booking: bookingPublic(b) }) : send(res, 404, { error: 'Запись не найдена' });
  }
  if ((mm = /^\/api\/bookings\/([a-f0-9]{12})\/cancel$/.exec(p)) && m === 'POST') {
    const b = await byToken();
    if (!b) return send(res, 404, { error: 'Запись не найдена' });
    if (b.status === 'booked') {
      db.prepare(`UPDATE bookings SET status='cancelled', cancel_reason='client' WHERE id=?`).run(b.id);
      notifyMaster(`❌ Клиент отменил запись\n${b.name}, ${b.phone}\n${b.date} в ${b.time}, ${b.service}` +
        (b.deposit && b.pay_status !== 'pending' && b.pay_status !== 'none' ? `\nБыла предоплата ${tg(b.deposit)} — свяжитесь с клиентом.` : '') + adminLink());
    }
    return send(res, 200, { booking: bookingPublic({ ...b, status: b.status === 'booked' ? 'cancelled' : b.status }) });
  }

  // ----- кабинет мастера -----
  if (p === '/api/admin/login' && m === 'POST') {
    if (limited(req, 'l', 10, 9e5)) return send(res, 429, { error: 'Слишком много попыток, подождите 15 минут' });
    if (!pwOk((await readBody(req)).password)) return send(res, 401, { error: 'Неверный пароль' });
    const secure = req.headers['x-forwarded-proto'] === 'https' || SITE_URL.startsWith('https') ? '; Secure' : '';
    return send(res, 200, { ok: true }, { 'Set-Cookie': `nb_admin=${makeSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}` });
  }
  if (p === '/api/admin/logout' && m === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': 'nb_admin=; Path=/; Max-Age=0' });
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return send(res, 401, { error: 'Нужен вход' });
    if (p === '/api/admin/state' && m === 'GET') {
      expireUnpaid();
      const days = {};
      for (const r of db.prepare('SELECT date,times FROM days').all()) days[r.date] = JSON.parse(r.times);
      const bookings = db.prepare('SELECT * FROM bookings ORDER BY date, time').all().map(({ token, ...b }) => b);
      return send(res, 200, { settings: s, days, bookings, notify: channels() });
    }
    if (p === '/api/admin/settings' && m === 'PUT') {
      const b = await readBody(req), n = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));
      const qr = typeof b.kaspiQr === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(b.kaspiQr) && b.kaspiQr.length < 1e6 ? b.kaspiQr : b.kaspiQr === '' ? '' : s.kaspiQr;
      const next = { ...s,
        master: clean(b.master, 60) || s.master, title: clean(b.title, 80), city: clean(b.city, 60), address: clean(b.address, 160),
        instagram: clean(b.instagram, 60).replace(/^@/, ''), whatsapp: clean(b.whatsapp, 30),
        deposit: n(b.deposit, 0, 100), regularFrom: n(b.regularFrom, 1, 999), silverFrom: n(b.silverFrom, 1, 999), silverPct: n(b.silverPct, 0, 90),
        goldFrom: n(b.goldFrom, 1, 999), goldPct: n(b.goldPct, 0, 90),
        template: (Array.isArray(b.template) ? b.template : []).filter(isTime).sort(),
        kaspiPhone: clean(b.kaspiPhone, 30), kaspiName: clean(b.kaspiName, 60),
        kaspiLink: /^https:\/\/[\w.-]+\//.test(String(b.kaspiLink || '')) ? clean(b.kaspiLink, 300) : '', kaspiQr: qr,
        services: (Array.isArray(b.services) ? b.services : []).slice(0, 40).map((x, i) => ({
          id: clean(x.id, 20) || 's' + Date.now().toString(36) + i, name: clean(x.name, 80) || 'Услуга', price: n(x.price, 0, 1e7), dur: n(x.dur, 5, 600) })),
      };
      saveSettings(next);
      return send(res, 200, { settings: next });
    }
    if ((mm = /^\/api\/admin\/days\/(\d{4}-\d{2}-\d{2})$/.exec(p)) && m === 'PUT') { putDay(mm[1], (await readBody(req)).times); return send(res, 200, { ok: true }); }
    if (p === '/api/admin/days' && m === 'PUT') {
      for (const [date, t] of Object.entries((await readBody(req)).days || {})) if (isDate(date)) putDay(date, t);
      return send(res, 200, { ok: true });
    }
    if ((mm = /^\/api\/admin\/bookings\/([a-f0-9]{12})$/.exec(p)) && m === 'PATCH') {
      const b = await readBody(req), cur = db.prepare('SELECT * FROM bookings WHERE id=?').get(mm[1]);
      if (!cur) return send(res, 404, { error: 'Нет такой записи' });
      const status = ['booked', 'done', 'noshow', 'cancelled'].includes(b.status) ? b.status : cur.status;
      const pay = ['none', 'pending', 'claimed', 'paid'].includes(b.payStatus) ? b.payStatus : cur.pay_status;
      try {
        db.prepare(`UPDATE bookings SET status=?, pay_status=?, expires_at=CASE WHEN ?='pending' THEN expires_at ELSE NULL END,
          cancel_reason=CASE WHEN ?='cancelled' THEN COALESCE(cancel_reason,'master') ELSE NULL END WHERE id=?`).run(status, pay, pay, status, cur.id);
      } catch { return send(res, 409, { error: 'Это время уже занято другой записью' }); }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/bookings' && m === 'POST') { // мастер записывает клиента сам (звонок, директ)
      const b = await readBody(req);
      const name = clean(b.name, 60), phone = clean(b.phone, 30), key = phoneKey(phone), svc = s.services.find((x) => x.id === b.serviceId);
      if (!name || key.length !== 10 || !svc || !isDate(b.date) || !isTime(b.time)) return send(res, 400, { error: 'Заполните имя, телефон, услугу и время' });
      const c = clientInfo(key, s), total = Math.round(svc.price * (100 - c.tier.pct) / 100);
      const row = { id: crypto.randomBytes(6).toString('hex'), token: crypto.randomBytes(16).toString('hex'), date: b.date, time: b.time,
        service_id: svc.id, service: svc.name, price: svc.price, discount: c.tier.pct, total, deposit: 0, name, phone, phone_key: key,
        comment: clean(b.comment, 300), status: 'booked', pay_status: 'none', expires_at: null, created_at: new Date().toISOString() };
      try {
        db.prepare(`INSERT INTO bookings (id,token,date,time,service_id,service,price,discount,total,deposit,name,phone,phone_key,comment,status,pay_status,expires_at,created_at)
          VALUES (:id,:token,:date,:time,:service_id,:service,:price,:discount,:total,:deposit,:name,:phone,:phone_key,:comment,:status,:pay_status,:expires_at,:created_at)`).run(row);
      } catch { return send(res, 409, { error: 'На это время уже есть запись' }); }
      const day = db.prepare('SELECT times FROM days WHERE date=?').get(b.date);
      const times = day ? JSON.parse(day.times) : [];
      if (!times.includes(b.time)) putDay(b.date, [...times, b.time]);
      return send(res, 201, { ok: true });
    }
    if (p === '/api/admin/export' && m === 'GET') {
      const dump = { exportedAt: new Date().toISOString(), settings: s, days: db.prepare('SELECT * FROM days').all(),
        bookings: db.prepare('SELECT * FROM bookings ORDER BY date, time').all().map(({ token, ...b }) => b) };
      return send(res, 200, dump, { 'Content-Disposition': `attachment; filename="zapis-backup-${ymd(new Date())}.json"` });
    }
    if (p === '/api/admin/test-notify' && m === 'POST') return send(res, 200, await notifyMaster('✅ Тестовое уведомление с сайта записи. Всё работает!'));
  }
  return send(res, 404, { error: 'Не найдено' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url.pathname.startsWith('/api/')) {
    try { await api(req, res, url); } catch (e) { console.error(e); if (!res.headersSent) send(res, 400, { error: 'Ошибка запроса' }); }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method' });
  serveStatic(res, url.pathname);
});
if (require.main === module) {
  server.listen(PORT, () => console.log(`Сайт записи: http://localhost:${PORT}`));
  setInterval(housekeeping, 60e3).unref();
  housekeeping();
}
module.exports = { server, db, notifyMaster, housekeeping };
