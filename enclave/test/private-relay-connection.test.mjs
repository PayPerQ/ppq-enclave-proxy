// Which connection a request to the private router travels on.
//
// `POST /private/v1/chat/completions` relays a body the client sealed: the
// enclave forwards those bytes as they arrived. That request is sent on a
// connection of its own, opened for it, used by no other request and closed
// when the response ends. Every other call the enclave makes to the router
// (here `GET /private/.well-known/hpke-keys`, which goes to the same host
// through the same tunnel) keeps using the shared keep-alive agent.
//
// This drives the real server against a fake horse-power and a fake router
// that records, per TLS connection, the requests it carried and whether it
// has closed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';
import { createSecureContext } from 'node:tls';

const CREDIT = '00000000-0000-4000-8000-000000000001';
const TINFOIL_HOST = 'inference.tinfoil.sh';
const USAGE = 'prompt=3,completion=1,total=4,model=kimi-k3,cost_usd=0.000032';
const SEALED = Buffer.from('sealed-ciphertext');

function haveOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'pipe' }); return true; } catch { return false; }
}
const SKIP = !haveOpenssl() && 'openssl not available';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
function listen(server, port) {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fake hp: authorizes everything, swallows settles and reports. */
function fakeHp(tls) {
  const server = https.createServer(tls, async (req, res) => {
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { /* not JSON */ }
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: CREDIT, api_key_id: 'key-under-test',
        resolved_model: body.model, is_free: false, upstreams: [],
      }));
    }
    if (req.url === '/enclave/settle') { res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { res.writeHead(204); return res.end(); }
    res.writeHead(404); return res.end();
  });
  return { server };
}

/**
 * Fake router. `connections` holds one record per TLS connection it accepted,
 * in order: the requests that arrived on it and whether it has closed. The
 * current case sets `mode` for the relay route.
 */
function fakeRouter(tls, otherNameTls) {
  const state = { mode: 'json', presentOtherName: false };
  const connections = [];
  const bySocket = new Map();
  // Chosen per handshake, so a case can make the NEXT new connection meet a
  // certificate that is trusted but issued for another name.
  const named = createSecureContext(tls);
  const otherName = createSecureContext(otherNameTls);
  const SNICallback = (_name, cb) => cb(null, state.presentOtherName ? otherName : named);
  const server = https.createServer({ ...tls, SNICallback }, async (req, res) => {
    const conn = bySocket.get(req.socket);
    const body = await readBody(req);
    conn.requests.push({ method: req.method, url: req.url, connection: req.headers.connection, bytes: body.length });
    if (req.method === 'GET' && req.url === '/.well-known/hpke-keys') {
      res.writeHead(200, { 'content-type': 'application/ohttp-keys' });
      return res.end('key-config');
    }
    if (state.mode === '500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end('{"error":"router error"}');
    }
    if (state.mode === 'cut') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-tinfoil-usage-metrics': USAGE, 'ehbp-response-nonce': 'ab' });
      res.write('opaque-sealed');
      return setTimeout(() => req.socket.destroy(), 50);
    }
    if (state.mode === 'stream' || state.mode === 'stream-open') {
      // The usage line is announced as a trailer and sent at the end; in
      // `stream-open` the end never comes, the client leaves first.
      res.writeHead(200, {
        'content-type': 'text/event-stream', 'ehbp-response-nonce': 'ab', trailer: 'X-Tinfoil-Usage-Metrics',
      });
      let n = 0;
      const timer = setInterval(() => {
        if (res.destroyed || req.socket.destroyed) return clearInterval(timer);
        res.write(Buffer.alloc(1_000, 0x73));
        if (state.mode === 'stream' && ++n >= 3) {
          clearInterval(timer);
          res.addTrailers({ 'X-Tinfoil-Usage-Metrics': USAGE });
          res.end();
        }
      }, 10);
      req.socket.on('close', () => clearInterval(timer));
      return undefined;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-tinfoil-usage-metrics': USAGE, 'ehbp-response-nonce': 'ab' });
    return res.end('opaque-sealed-bytes');
  });
  server.on('secureConnection', (socket) => {
    const conn = { id: connections.length + 1, requests: [], closed: false };
    connections.push(conn);
    bySocket.set(socket, conn);
    socket.on('close', () => { conn.closed = true; });
  });
  return { server, state, connections };
}

let env;

before(async () => {
  if (SKIP) return;
  const dir = mkdtempSync(join(tmpdir(), 'private-relay-connection-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=DNS:localhost,DNS:${TINFOIL_HOST}`,
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  // A second certificate the enclave trusts as much as the first, but which
  // does not name the router.
  const otherKeyPath = join(dir, 'other-key.pem');
  const otherCertPath = join(dir, 'other-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=other.invalid', '-addext', 'subjectAltName=DNS:other.invalid',
    '-keyout', otherKeyPath, '-out', otherCertPath], { stdio: 'pipe' });
  const otherNameTls = { key: readFileSync(otherKeyPath), cert: readFileSync(otherCertPath) };
  const caPath = join(dir, 'ca.pem');
  writeFileSync(caPath, Buffer.concat([tls.cert, otherNameTls.cert]));

  const [inboundPort, hpPort, routerPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const router = fakeRouter(tls, otherNameTls);
  await Promise.all([listen(hp.server, hpPort), listen(router.server, routerPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      ENCLAVE_SETTLE_SECRET: 'test-secret',
      TINFOIL_PORT: String(routerPort), TINFOIL_API_KEY: 'test-tinfoil-key',
      NODE_EXTRA_CA_CERTS: caPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { text: '' };
  child.stdout.on('data', (d) => { logs.text += d; });
  child.stderr.on('data', (d) => { logs.text += d; });
  env = { dir, inboundPort, hp, router, child, logs };
  await waitFor(() => /listening \(TLS\)/.test(logs.text) || /worker \d listening/.test(logs.text), 'the server to listen');
});

after(async () => {
  if (!env) return;
  env.child.kill('SIGKILL');
  for (const s of [env.hp.server, env.router.server]) s.closeAllConnections?.();
  await Promise.all([env.hp.server, env.router.server].map((s) => new Promise((r) => s.close(r))));
  rmSync(env.dir, { recursive: true, force: true });
});

async function waitFor(predicate, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = predicate();
    if (hit) return hit;
    await sleep(25);
  }
  return assert.fail(`timed out waiting for ${what}\n${env?.logs.text ?? ''}`);
}

/**
 * One request to the enclave. Resolves `{ status, body, trailers }` when the
 * answer ends; with `abortAfterBytes`, hangs up once that many body bytes have
 * arrived and resolves what it had.
 */
function call(method, path, { headers = {}, body, abortAfterBytes = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port: env.inboundPort, path, method, rejectUnauthorized: false, agent: false,
      headers: { ...(body ? { 'content-length': body.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      let seen = 0;
      const done = () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), trailers: res.trailers });
      res.on('data', (c) => {
        chunks.push(c);
        seen += c.length;
        if (abortAfterBytes > 0 && seen >= abortAfterBytes) { r.destroy(); done(); }
      });
      res.on('end', done);
      res.on('error', done);
    });
    r.on('error', (e) => (abortAfterBytes > 0 ? resolve({ status: 0 }) : reject(e)));
    r.end(body);
  });
}

const relay = (extra = {}) =>
  call('POST', '/private/v1/chat/completions', {
    headers: {
      'content-type': 'application/json', 'x-credit-id': CREDIT, 'x-query-source': 'api',
      'x-private-model': 'private/kimi-k3', 'ehbp-encapsulated-key': 'aa',
    },
    body: SEALED,
    ...extra,
  });
const hpkeKeys = () => call('GET', '/private/.well-known/hpke-keys');

/**
 * Run one call and return the router connection that carried it. Each case
 * runs these one at a time, so the connection that grew is that call's.
 */
async function connectionOf(run, expectStatus = 200) {
  const conns = env.router.connections;
  const before = conns.map((c) => c.requests.length);
  const answer = await run();
  if (expectStatus !== null) assert.equal(answer.status, expectStatus);
  const grew = conns.filter((c, i) => c.requests.length > (before[i] ?? 0));
  assert.equal(grew.length, 1, 'the call reached the router as one request on one connection');
  const conn = grew[0];
  assert.equal(conn.requests.length - (before[conns.indexOf(conn)] ?? 0), 1);
  return { conn, answer, request: conn.requests.at(-1) };
}
const closed = (conn, what) => waitFor(() => conn.closed, `${what} to close`, 3_000);

test("the enclave's own calls to the router reuse one kept-alive connection", { skip: SKIP }, async () => {
  const first = await connectionOf(hpkeKeys);
  const second = await connectionOf(hpkeKeys);
  assert.equal(second.conn.id, first.conn.id, 'the second call rides the connection the first one opened');
  assert.equal(first.conn.closed, false, 'and it stays open for the next');
  assert.notEqual(first.request.connection, 'close');
});

test('a sealed relay request travels on a connection no other request uses', { skip: SKIP }, async () => {
  env.router.state.mode = 'json';
  // A kept-alive connection to the router is idle and available.
  const shared = await connectionOf(hpkeKeys);
  assert.equal(shared.conn.closed, false);

  const a = await connectionOf(relay);
  assert.equal(a.request.url, '/v1/chat/completions');
  assert.equal(a.request.bytes, SEALED.length, 'the sealed body arrives whole');
  assert.notEqual(a.conn.id, shared.conn.id, 'not the idle shared connection');
  assert.equal(a.request.connection, 'close', 'the request says the connection ends with it');

  const b = await connectionOf(relay);
  assert.notEqual(b.conn.id, a.conn.id, 'a second relay request does not share the first one\'s connection');
  assert.notEqual(b.conn.id, shared.conn.id);

  // Each relay connection carried exactly its one request, and is gone.
  await closed(a.conn, 'the first relay connection');
  await closed(b.conn, 'the second relay connection');
  assert.deepEqual(a.conn.requests.map((r) => r.url), ['/v1/chat/completions']);
  assert.deepEqual(b.conn.requests.map((r) => r.url), ['/v1/chat/completions']);

  // The enclave's own calls are where they were: same shared connection,
  // still open, and no relay request ever arrived on it.
  const again = await connectionOf(hpkeKeys);
  assert.equal(again.conn.id, shared.conn.id, 'the shared connection is still the one in use');
  assert.equal(shared.conn.closed, false);
  assert.equal(shared.conn.requests.some((r) => r.url === '/v1/chat/completions'), false);
});

test('relay requests in flight together each have their own connection', { skip: SKIP }, async () => {
  env.router.state.mode = 'stream';
  const conns = env.router.connections;
  const from = conns.length;
  const answers = await Promise.all([relay(), relay(), relay()]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
  const mine = conns.slice(from);
  assert.equal(mine.length, 3, 'three requests, three new connections');
  for (const c of mine) {
    await closed(c, `relay connection ${c.id}`);
    assert.equal(c.requests.length, 1);
  }
});

test('a streamed answer still relays the usage trailer, then the connection closes', { skip: SKIP }, async () => {
  env.router.state.mode = 'stream';
  const { conn, answer } = await connectionOf(relay);
  assert.equal(answer.body.length, 3_000, 'every sealed chunk is relayed');
  assert.equal(answer.trailers['x-tinfoil-usage-metrics'], USAGE);
  await closed(conn, 'the relay connection');
  assert.equal(conn.requests.length, 1);
});

test('the relay connection closes when the client leaves mid-stream', { skip: SKIP }, async () => {
  env.router.state.mode = 'stream-open';
  const { conn } = await connectionOf(() => relay({ abortAfterBytes: 2_000 }), null);
  await closed(conn, 'the relay connection');
  assert.equal(conn.requests.length, 1);
});

test('the relay connection closes after a non-2xx answer', { skip: SKIP }, async () => {
  env.router.state.mode = '500';
  const { conn, answer } = await connectionOf(relay, 500);
  assert.equal(answer.body.toString(), '{"error":"router error"}', "the router's own answer is passed through");
  await closed(conn, 'the relay connection');
  assert.equal(conn.requests.length, 1);
});

test('an answer the router cuts short leaves no connection behind, and the next relay opens its own', { skip: SKIP }, async () => {
  env.router.state.mode = 'cut';
  const cut = await connectionOf(relay);
  await closed(cut.conn, 'the cut connection');
  env.router.state.mode = 'json';
  const next = await connectionOf(relay);
  assert.notEqual(next.conn.id, cut.conn.id);
  assert.equal(next.answer.body.toString(), 'opaque-sealed-bytes');
  await closed(next.conn, 'the relay connection');
});

test("the relay's own connection still verifies the router's certificate for the router's name", { skip: SKIP }, async () => {
  env.router.state.mode = 'json';
  const conns = env.router.connections;
  const requestsSeen = () => conns.reduce((n, c) => n + c.requests.length, 0);
  const seen = requestsSeen();
  const logged = env.logs.text.length;
  env.router.state.presentOtherName = true;
  try {
    const answer = await relay();
    assert.equal(answer.status, 502, 'a certificate for another name is refused');
    assert.equal(requestsSeen(), seen, 'and the sealed request is never sent');
    assert.match(env.logs.text.slice(logged), /private relay upstream error: .*altnames/);
  } finally {
    env.router.state.presentOtherName = false;
  }
  // With the router's own certificate back, the next relay request is served.
  const next = await connectionOf(relay);
  await closed(next.conn, 'the relay connection');
});
