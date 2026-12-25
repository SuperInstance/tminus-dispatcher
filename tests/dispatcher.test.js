// Each test starts its own dispatcher on a free port and talks to it over the wire.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');

async function startServer(t, env = {}) {
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const childEnv = { ...process.env, TMINUS_PORT: String(port), ...env };
  if (!('TMINUS_HOST' in env)) delete childEnv.TMINUS_HOST;
  const proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env: childEnv });
  t.after(() => proc.kill('SIGKILL'));
  let banner = '';
  await new Promise((resolve, reject) => {
    proc.on('exit', () => reject(new Error('server exited: ' + banner)));
    proc.stdout.on('data', (d) => { banner += d; if (banner.includes('Beat')) resolve(); });
  });
  return { port, proc, banner: () => banner };
}

async function agent(t, port, name, groups) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  t.after(() => ws.terminate());
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const self = {
    ws,
    inbox,
    send: (type, payload, seq) => ws.send(JSON.stringify({ type, seq, payload })),
    async next(type, timeout = 2000) {
      const end = Date.now() + timeout;
      for (;;) {
        const i = inbox.findIndex((m) => m.type === type);
        if (i >= 0) return inbox.splice(i, 1)[0];
        if (Date.now() > end) throw new Error(`${name}: no ${type}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
  self.send('REGISTER', { name });
  self.id = (await self.next('REGISTERED')).payload.agent_id;
  if (groups) {
    self.send('SUBSCRIBE', { phase_groups: groups });
    await self.next('REGISTERED');
  }
  return self;
}

async function fireAndReport(a, group) {
  await a.next('PRIMED');
  a.send('FIRE', {});
  await a.next('FIRE_ACK');
  a.send('REPORT', { result: 'ok', phase_group: group });
  await a.next('COMPLETE_ACK');
}

const settle = () => new Promise((r) => setTimeout(r, 200));

test('PHASE_ADVANCE is sent once every agent in the group has reported', async (t) => {
  const { port } = await startServer(t);
  const a = await agent(t, port, 'a', ['g']);
  const b = await agent(t, port, 'b', ['g']);

  a.send('CUE', { target_id: b.id, offset_beats: 0, phase_group: 'g' });
  await fireAndReport(b, 'g');
  // b reporting twice must not stand in for a
  b.send('REPORT', { result: 'ok', phase_group: 'g' });
  await b.next('COMPLETE_ACK');
  await settle();
  assert.ok(!b.inbox.some((m) => m.type === 'PHASE_ADVANCE'), 'advanced without a');

  a.send('REPORT', { result: 'ok', phase_group: 'g' });
  for (const who of [a, b]) {
    assert.deepStrictEqual((await who.next('PHASE_ADVANCE')).payload, { group: 'g', point: 'P_001' });
  }

  // the next cue opens the next point
  a.send('CUE', { target_id: b.id, offset_beats: 0, phase_group: 'g' });
  await fireAndReport(b, 'g');
  a.send('REPORT', { result: 'ok', phase_group: 'g' });
  assert.strictEqual((await a.next('PHASE_ADVANCE')).payload.point, 'P_002');
});

test('a group advances when the last agent it was waiting for leaves', async (t) => {
  const { port } = await startServer(t);
  const a = await agent(t, port, 'a', ['g']);
  const b = await agent(t, port, 'b', ['g']);

  a.send('CUE', { target_id: b.id, offset_beats: 0, phase_group: 'g' });
  await fireAndReport(b, 'g');
  a.ws.close();
  assert.strictEqual((await b.next('PHASE_ADVANCE')).payload.point, 'P_001');
});

test('a report from outside the group does not advance it', async (t) => {
  const { port } = await startServer(t);
  const a = await agent(t, port, 'a', ['g']);
  const outsider = await agent(t, port, 'o', ['other']);

  outsider.send('CUE', { target_id: a.id, offset_beats: 0, phase_group: 'g' });
  outsider.send('REPORT', { result: 'ok', phase_group: 'g' });
  await outsider.next('COMPLETE_ACK');
  await settle();
  assert.ok(!a.inbox.some((m) => m.type === 'PHASE_ADVANCE'));
});

test('an ERROR carries the sequence number of the request it answers', async (t) => {
  const { port } = await startServer(t);
  const a = await agent(t, port, 'a', ['g']);
  a.send('FIRE', {}, 41);
  const err = await a.next('ERROR');
  assert.strictEqual(err.seq, 42); // same convention as every other reply
});

test('a message or request it cannot handle does not stop the dispatcher', async (t) => {
  const { port, proc } = await startServer(t);
  const a = await agent(t, port, 'a', ['g']);

  const bad = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((r) => bad.once('open', r));
  bad.send('null');
  bad.send(JSON.stringify({ type: 'REGISTER', payload: { name: 7 } }));

  a.send('CUE', { target_id: a.id, offset_beats: 'soon', phase_group: 'g' });
  assert.strictEqual((await a.next('ERROR')).payload.code, 'INVALID_PAYLOAD');

  const sock = net.connect(port, '127.0.0.1');
  sock.end('GET /health HTTP/1.1\r\nHost: not a host\r\nConnection: close\r\n\r\n');
  await new Promise((r) => sock.on('close', r).resume());
  await settle();

  assert.strictEqual(proc.exitCode, null, 'dispatcher exited');
  a.send('PING', {});
  await a.next('PONG');
});

test('listens on this machine unless TMINUS_HOST says otherwise', async (t) => {
  const first = await startServer(t);
  assert.match(first.banner(), /ws:\/\/127\.0\.0\.1:/);

  const lan = Object.values(os.networkInterfaces()).flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal);
  if (lan) {
    await assert.rejects(new Promise((resolve, reject) => {
      const s = net.connect({ port: first.port, host: lan.address, timeout: 1000 }, resolve);
      s.on('error', reject);
      s.on('timeout', () => reject(new Error('timeout')));
    }));
  }

  const open = await startServer(t, { TMINUS_HOST: '0.0.0.0' });
  assert.match(open.banner(), /ws:\/\/0\.0\.0\.0:/);
});

test('by default, answers on every loopback address localhost can mean', async (t) => {
  const { port } = await startServer(t);
  const loopbacks = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i.address === '127.0.0.1' || i.address === '::1');
  await settle();
  for (const { address } of loopbacks) {
    const host = address.includes(':') ? `[${address}]` : address;
    const ws = new WebSocket(`ws://${host}:${port}`);
    t.after(() => ws.terminate());
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  }
});

test('the simulation passes', async (t) => {
  const { port } = await startServer(t);
  const sim = spawn(process.execPath, ['tests/simulate.js'], {
    cwd: ROOT,
    env: { ...process.env, TMINUS_URL: `ws://127.0.0.1:${port}` },
  });
  let out = '';
  sim.stdout.on('data', (d) => { out += d; });
  sim.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((r) => sim.on('close', r));
  assert.strictEqual(code, 0, out);
});

test('npm installs a tminus-dispatcher command', () => {
  assert.strictEqual(require('../package.json').bin?.['tminus-dispatcher'], 'src/index.js');
});

test('requiring the package gives the class and starts nothing', () => {
  const { spawnSync } = require('child_process');
  // A server left running would keep this process alive until the timeout.
  const out = spawnSync(process.execPath, ['-e', `
    const { TminusDispatcher } = require(${JSON.stringify(ROOT)});
    const d = new TminusDispatcher();
    console.log(d.getStatus().status);
  `], { encoding: 'utf8', timeout: 5000 });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.strictEqual(out.stdout.trim(), 'ok');
});
