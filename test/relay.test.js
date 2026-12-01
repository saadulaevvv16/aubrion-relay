const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const { test } = require('node:test');

test('isolated Relay supports legacy polling and correlates Remote reports', async t => {
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const key = 'local-test';
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(port), RELAY_SECRET: key, AUBRION_TEST_PANEL: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  const base = 'http://127.0.0.1:' + port;
  const car = 'simulated';
  const client = (endpoint, options) => fetch(base + endpoint, { ...options, signal: AbortSignal.timeout(6000) });
  const query = new URLSearchParams({ key, car });
  const post = (endpoint, body) => client('/api/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, car, ...body }),
  });
  const poll = (tracked = false) => client('/api/poll?' + query + (tracked ? '&protocol=2' : ''));
  const state = async id => (await client('/api/state?' + query + '&protocol=2&id=' + id)).json();

  assert.equal((await client('/v51/')).status, 200);
  assert.equal((await post('cmd', { action: 'trunk_open' })).status, 400);
  assert.equal((await post('cmd', { action: 'trunk_open', protocol: 2 })).status, 409);

  const waiting = poll(true);
  while (!(await state('')).trackedOnline) await new Promise(resolve => setTimeout(resolve, 10));
  const created = await (await post('cmd', { action: 'win_rr_half', protocol: 2 })).json();
  assert.equal(created.phase, 'dispatched');
  assert.deepEqual(await (await waiting).json(), { cmd: 'win_rr_half', id: created.id });
  assert.equal((await state(created.id)).command.phase, 'dispatched');
  assert.equal((await post('status', { car: 'other', id: created.id, result: 'submitted' })).status, 409);
  assert.equal((await post('status', { id: created.id, result: 'confirmed' })).status, 400);
  assert.equal((await post('status', { id: created.id, result: 'submitted' })).status, 200);
  assert.equal((await state(created.id)).command.phase, 'submitted');
  assert.equal((await post('status', { id: created.id, result: 'unsupported' })).status, 409);

  const location = await (await post('cmd', { action: 'loc', protocol: 2 })).json();
  assert.equal(location.phase, 'queued');
  await post('cmd', { action: 'ac_on' });
  assert.deepEqual(await (await poll()).json(), { cmd: 'ac_on' });
  assert.deepEqual(await (await poll(true)).json(), { cmd: 'loc', id: location.id });
  assert.equal((await post('status', { id: location.id, result: 'location_received', lat: 100, lon: 40 })).status, 400);
  assert.equal((await post('status', { id: location.id, result: 'location_received', lat: 50, lon: 40 })).status, 200);
  const result = await state(location.id);
  assert.equal(result.command.phase, 'location_received');
  assert.equal(result.location.lat, 50);
  assert.equal(result.location.lon, 40);
});
