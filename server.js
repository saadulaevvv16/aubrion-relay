// Aubrion Relay — крошечный сервер-посредник между веб-панелью и магнитолой.
// Без внешних зависимостей (чистый Node). Хранит очередь команд и статус в памяти.
//
// Запуск:  RELAY_SECRET=мойсекрет PORT=8080 node server.js
//
// API:
//   GET  /api/poll?key=SECRET&car=ID        — магнитола ждёт команду (long-poll ~25с)
//   POST /api/status  {key,car,online,lat,lon,note}  — магнитола шлёт статус/локацию
//   POST /api/cmd     {key,car,action}       — панель кладёт команду
//   GET  /api/state?key=SECRET&car=ID        — панель читает статус/локацию
//   GET  /                                   — веб-панель

const http = require('http');
const { randomUUID } = require('node:crypto');
const fs   = require('fs');
const path = require('path');

const SECRET = process.env.RELAY_SECRET || 'aubrion';
const PORT   = process.env.PORT || 8080;
const staging = process.env.AUBRION_STAGING === '1';
const stagingCar = 'deepal1-test';
if (staging && (!process.env.RELAY_SECRET || !/^[a-f0-9]{64}$/.test(SECRET))) {
  throw new Error('Staging requires a dedicated 32-byte hexadecimal Relay secret');
}
const COMMAND_TTL = 30000;
const RESULT_TTL = 300000;
const MAX_COMMANDS = 100;
const TRACKED_ONLY = new Set(["win_fl_close","win_fl_half","win_fl_open","win_fr_close","win_fr_half","win_fr_open","win_rl_close","win_rl_half","win_rl_open","win_rr_close","win_rr_half","win_rr_open","trunk_open","trunk_close"]);
const REMOTE_RESULTS = new Set(['submitted', 'unsupported', 'unconfirmed', 'location_received', 'location_unavailable']);

// состояние по машинам: carId -> {queue, waiters, status, location, lastSeen}
const cars = new Map();
function car(id) {
  if (!cars.has(id)) cars.set(id, { queue: [], waiters: [], commands: new Map(), trackedSeen: 0, status: null, location: null, lastSeen: 0 });
  return cars.get(id);
}

const ALLOWED = new Set([
  'ac_on','ac_off','heat_on','heat_off','fan_on','fan_off','temp_up','temp_down',
  'win_open','win_close','win_half','win_fl','win_fr','win_rl','win_rr',
  'lock','unlock','trunk','mirrors','ready','loc','status'
]);

function validLocation(b) {
  return Number.isFinite(b.lat) && Math.abs(b.lat) <= 90 &&
         Number.isFinite(b.lon) && Math.abs(b.lon) <= 180;
}

function prune(c, now) {
  c.queue = c.queue.filter(entry => !entry.id || now < entry.createdAt + COMMAND_TTL);
  for (const [id, entry] of c.commands) {
    if (now >= entry.createdAt + RESULT_TTL) c.commands.delete(id);
    else if (now >= entry.createdAt + COMMAND_TTL &&
             (entry.phase === 'queued' || entry.phase === 'dispatched')) entry.phase = 'expired';
  }
}

function deliver(res, entry) {
  if (!entry.id) return send(res, 200, { cmd: entry.action });
  entry.phase = 'dispatched';
  return send(res, 200, { cmd: entry.action, id: entry.id });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8',
                        'Cache-Control': 'no-store',
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Allow-Headers': 'Content-Type' });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  if (req.method === 'OPTIONS') { send(res, 204, {}); return; }

  // --- магнитола ждёт команду ---
  if (p === '/api/poll' && req.method === 'GET') {
    if (u.searchParams.get('key') !== SECRET) return send(res, 403, { error: 'bad key' });
    if (staging && u.searchParams.get('car') !== stagingCar) return send(res, 403, { error: 'bad car' });
    const c = car(u.searchParams.get('car') || 'default');
    const tracked = u.searchParams.get('protocol') === '2';
    c.lastSeen = Date.now();
    if (tracked) c.trackedSeen = c.lastSeen;
    prune(c, c.lastSeen);
    const next = c.queue.findIndex(entry => !entry.id || tracked);
    if (next !== -1) return deliver(res, c.queue.splice(next, 1)[0]);
    // держим до 25 секунд, пока не прилетит команда
    const t = setTimeout(() => {
      c.waiters = c.waiters.filter(w => w !== waiter);
      send(res, 200, { cmd: null });
    }, 25000);
    const waiter = { tracked, deliver(entry) { clearTimeout(t); deliver(res, entry); } };
    c.waiters.push(waiter);
    res.on('close', () => { clearTimeout(t); c.waiters = c.waiters.filter(w => w !== waiter); });
    return;
  }

  // --- магнитола шлёт статус/локацию ---
  if (p === '/api/status' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.key !== SECRET) return send(res, 403, { error: 'bad key' });
    if (staging && b.car !== stagingCar) return send(res, 403, { error: 'bad car' });
    const c = car(b.car || 'default');
    c.lastSeen = Date.now();
    prune(c, c.lastSeen);
    if (b.id !== undefined) {
      const entry = c.commands.get(b.id);
      if (!entry || entry.phase !== 'dispatched') return send(res, 409, { error: 'command not pending' });
      const isLocation = b.result === 'location_received' || b.result === 'location_unavailable';
      if (!REMOTE_RESULTS.has(b.result) || (entry.action === 'loc') !== isLocation)
        return send(res, 400, { error: 'bad result' });
      if (b.result === 'location_received' && !validLocation(b))
        return send(res, 400, { error: 'bad location' });
      entry.phase = b.result;
    }
    if (b.note !== undefined) c.status = { note: b.note, t: Date.now() };
    if (validLocation(b))
      c.location = { lat: b.lat, lon: b.lon, t: Date.now() };
    return send(res, 200, { ok: true });
  }

  // --- панель кладёт команду ---
  if (p === '/api/cmd' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.key !== SECRET) return send(res, 403, { error: 'bad key' });
    const tracked = b.protocol === 2;
    if (staging && (b.car !== stagingCar || !tracked || !['loc', 'status'].includes(b.action)))
      return send(res, 403, { error: 'staging accepts location and status only' });
    if (!ALLOWED.has(b.action) && !(tracked && TRACKED_ONLY.has(b.action)))
      return send(res, 400, { error: 'bad action' });
    const c = car(b.car || 'default');
    const now = Date.now();
    prune(c, now);
    if (tracked && now - c.trackedSeen >= 40000)
      return send(res, 409, { error: 'compatible Remote offline' });
    if (c.queue.length >= MAX_COMMANDS || (tracked && c.commands.size >= MAX_COMMANDS))
      return send(res, 429, { error: 'queue full' });
    const entry = { action: b.action };
    if (tracked) {
      Object.assign(entry, { id: randomUUID(), phase: 'queued', createdAt: now });
      c.commands.set(entry.id, entry);
    }
    const next = c.waiters.findIndex(waiter => !tracked || waiter.tracked);
    if (next !== -1) c.waiters.splice(next, 1)[0].deliver(entry);
    else c.queue.push(entry);
    return send(res, 200, tracked ? { ok: true, id: entry.id, phase: entry.phase } : { ok: true });
  }

  // --- панель читает статус ---
  if (p === '/api/state' && req.method === 'GET') {
    if (u.searchParams.get('key') !== SECRET) return send(res, 403, { error: 'bad key' });
    if (staging && u.searchParams.get('car') !== stagingCar) return send(res, 403, { error: 'bad car' });
    const c = car(u.searchParams.get('car') || 'default');
    const now = Date.now();
    prune(c, now);
    const id = u.searchParams.get('id');
    const command = id ? c.commands.get(id) : null;
    return send(res, 200, { online: now - c.lastSeen < 40000, lastSeen: c.lastSeen,
      status: c.status, location: c.location,
      ...(u.searchParams.get('protocol') === '2' && {
        trackedOnline: now - c.trackedSeen < 40000,
        command: command ? { id, phase: command.phase } : null,
      }),
    });
  }

  if (p === '/v51/' && req.method === 'GET' && process.env.AUBRION_TEST_PANEL === '1') {
    fs.readFile(path.join(__dirname, 'design', 'v5.1-live-test.html'), (e, data) => {
      if (e) { res.writeHead(500); res.end('no test panel'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }

  // --- веб-панель ---
  if (p === '/' || p === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (e, data) => {
      if (e) { res.writeHead(500); res.end('no panel'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  res.writeHead(404); res.end('not found');
});

server.listen(PORT, staging ? '127.0.0.1' : undefined,
  () => console.log('Aubrion relay on :' + PORT));

