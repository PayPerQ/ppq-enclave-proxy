import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_KEEP_ALIVE_MS,
  MAX_IDLE_PER_BOX,
  MAX_KEEP_ALIVE_MS,
  MIN_IDLE_PER_WORKER,
  MIN_KEEP_ALIVE_MS,
  createConnectionPolicy,
  idleLimitPerWorker,
  keepAliveMsFrom,
} from '../src/connectionPolicy.mjs';

test('idle time from the init blob is clamped; unusable values mean the default', () => {
  for (const v of [undefined, null, '', 'abc', '0', '-5', 'NaN']) assert.equal(keepAliveMsFrom(v), DEFAULT_KEEP_ALIVE_MS, String(v));
  assert.equal(keepAliveMsFrom('60'), 60_000);
  assert.equal(keepAliveMsFrom(' 120 '), 120_000);
  assert.equal(keepAliveMsFrom('1'), MIN_KEEP_ALIVE_MS);
  assert.equal(keepAliveMsFrom('99999'), MAX_KEEP_ALIVE_MS);
});

test("a worker's idle limit is its share of the box's", () => {
  assert.equal(idleLimitPerWorker(6), MAX_IDLE_PER_BOX / 6);
  assert.equal(idleLimitPerWorker(1), MAX_IDLE_PER_BOX);
  assert.equal(idleLimitPerWorker(64), MIN_IDLE_PER_WORKER);
  assert.equal(idleLimitPerWorker(0), MAX_IDLE_PER_BOX);
});

/** A socket/request/response trio good enough for the policy's bookkeeping. */
function fakeSocket(clientIp) {
  const s = new EventEmitter();
  s.clientIp = clientIp;
  s.destroyed = false;
  s.destroy = () => {
    if (s.destroyed) return;
    s.destroyed = true;
    s.emit('close');
  };
  return s;
}
function request(policy, socket) {
  const res = new EventEmitter();
  res.headers = {};
  res.headersSent = false;
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  policy.onRequest({ socket }, res);
  return res;
}

test('over the worker limit the longest-idle connection is closed, never a busy one', () => {
  const policy = createConnectionPolicy({ maxIdle: 2, maxIdlePerAddress: 100 });
  const [a, b, c] = [fakeSocket(), fakeSocket(), fakeSocket()];
  policy.onConnection(a);
  const busy = request(policy, a); // a has a request in flight
  policy.onConnection(b);
  policy.onConnection(c);
  assert.deepEqual([a.destroyed, b.destroyed, c.destroyed], [false, false, false]);
  const d = fakeSocket();
  policy.onConnection(d); // idle: b, c, d -> b goes
  assert.deepEqual([a.destroyed, b.destroyed, c.destroyed, d.destroyed], [false, true, false, false]);
  busy.emit('close'); // a becomes the newest idle -> c goes
  assert.deepEqual([a.destroyed, c.destroyed, d.destroyed], [false, true, false]);
  const s = policy.snapshot();
  assert.equal(s.closed_idle_limit, 2);
  assert.equal(s.open, 2);
  assert.equal(s.idle, 2);
  assert.equal(s.accepted, 4);
});

test('one client address is limited on its own, leaving other clients alone', () => {
  const policy = createConnectionPolicy({ maxIdle: 100, maxIdlePerAddress: 2 });
  const other = fakeSocket('198.51.100.7');
  policy.onConnection(other);
  const mine = [1, 2, 3, 4].map(() => fakeSocket('203.0.113.9'));
  mine.forEach((s) => policy.onConnection(s));
  assert.deepEqual(mine.map((s) => s.destroyed), [true, true, false, false]);
  assert.equal(other.destroyed, false);
  assert.equal(policy.snapshot().closed_address_limit, 2);
  // A connection with no known address (the web port) is only under the worker limit.
  const anonymous = [1, 2, 3, 4].map(() => fakeSocket());
  anonymous.forEach((s) => policy.onConnection(s));
  assert.ok(anonymous.every((s) => !s.destroyed));
});

test('past its age a connection answers Connection: close, once counted', () => {
  let t = 0;
  const policy = createConnectionPolicy({ maxAgeMs: 1000, now: () => t, random: () => 0.5 });
  const s = fakeSocket();
  policy.onConnection(s);
  t = 999;
  const early = request(policy, s);
  assert.equal(early.headers.connection, undefined);
  early.emit('close');
  t = 1000;
  const late = request(policy, s);
  assert.equal(late.headers.connection, 'close');
  const again = request(policy, s);
  assert.equal(again.headers.connection, 'close');
  assert.equal(policy.snapshot().retired, 1);
});

test('the age is jittered by ten percent either way', () => {
  for (const [r, at] of [[0, 900], [1, 1100]]) {
    let t = 0;
    const policy = createConnectionPolicy({ maxAgeMs: 1000, now: () => t, random: () => r });
    const s = fakeSocket();
    policy.onConnection(s);
    t = at - 1;
    assert.equal(request(policy, s).headers.connection, undefined);
    t = at;
    assert.equal(request(policy, s).headers.connection, 'close');
  }
});

test('an upgraded connection is never idle and never closed here', () => {
  const policy = createConnectionPolicy({ maxIdle: 1 });
  const ws = fakeSocket();
  policy.onConnection(ws);
  const res = request(policy, ws);
  policy.onUpgrade({ socket: ws });
  res.emit('close');
  policy.onConnection(fakeSocket());
  policy.onConnection(fakeSocket());
  assert.equal(ws.destroyed, false);
  assert.equal(policy.snapshot().idle, 1);
});

test('a closed connection leaves no state behind', () => {
  const policy = createConnectionPolicy();
  const s = fakeSocket('203.0.113.9');
  policy.onConnection(s);
  s.destroy();
  assert.deepEqual([policy.snapshot().open, policy.snapshot().idle], [0, 0]);
  // A response that ends after its socket closed does not bring it back.
  const t = fakeSocket();
  policy.onConnection(t);
  const res = request(policy, t);
  t.destroy();
  res.emit('close');
  assert.deepEqual([policy.snapshot().open, policy.snapshot().idle], [0, 0]);
});

test('on a real server: the idle time is advertised and an aged connection closes after its response', async () => {
  let t = 0;
  const policy = createConnectionPolicy({ keepAliveMs: 30_000, maxAgeMs: 1000, now: () => t, random: () => 0.5 });
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  // The policy listens for 'secureConnection' (an https server); a plain one emits 'connection'.
  policy.attach(server);
  server.on('connection', policy.onConnection);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sock = net.connect(server.address().port, '127.0.0.1');
  let buf = '';
  let closed = false;
  sock.on('data', (d) => { buf += d; });
  sock.on('close', () => { closed = true; });
  const roundTrip = async () => {
    buf = '';
    sock.write('POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhi');
    for (let i = 0; i < 200 && !buf.includes('ok'); i++) await new Promise((r) => setTimeout(r, 5));
    return buf.toLowerCase();
  };
  try {
    const first = await roundTrip();
    assert.match(first, /keep-alive: timeout=30/);
    assert.match(first, /connection: keep-alive/);
    assert.equal(policy.snapshot().idle, 1);
    t = 2000;
    const second = await roundTrip();
    assert.match(second, /^http\/1\.1 200/);
    assert.match(second, /connection: close/);
    for (let i = 0; i < 200 && !closed; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(closed, true);
    assert.equal(policy.snapshot().open, 0);
  } finally {
    sock.destroy();
    await new Promise((r) => server.close(r));
  }
});
