// The request-target check on the api port, driven through the real server:
// reached the way nginx reaches that port (a PROXY header, then TLS), against
// a fake horse-power that records every request and every Upgrade it is sent.
// A request-target that is not origin-form is answered 400 by the enclave and
// horse-power sees nothing; a near-miss of an enclave route keeps its 404;
// origin-form requests are proxied as typed; the plain port is as it was.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

const CLIENT_IP = '203.0.113.9';
const UPGRADE_HEADERS =
  'Host: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

function haveOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'pipe' }); return true; } catch { return false; }
}
const SKIP = !haveOpenssl() && 'openssl not available';
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let env;

before(async () => {
  if (SKIP) return;
  const dir = mkdtempSync(join(tmpdir(), 'request-target-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const creds = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  // Fake horse-power. `seen` is what the proxy sent it; the enclave's own
  // calls (`/enclave/*`: error reports and the like) are kept apart.
  const hp = { seen: [], upgrades: [] };
  const hpServer = https.createServer(creds, (req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url.startsWith('/enclave/')) { res.writeHead(204); return res.end(); }
      hp.seen.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hp: true, method: req.method, url: req.url }));
    });
  });
  hpServer.on('upgrade', (req, socket) => {
    hp.upgrades.push({ method: req.method, url: req.url, headers: req.headers });
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 6\r\n\r\ndenied');
  });
  const or = https.createServer(creds, (req, res) => { res.writeHead(404); res.end(); });

  const [inboundPort, ppPort, hpPort, orPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  await Promise.all([listen(hpServer, hpPort), listen(or, orPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort), PP_PORT: String(ppPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', PASSTHROUGH_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENROUTER_API_KEY: 'test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { text: '' };
  child.stdout.on('data', (d) => { logs.text += d; });
  child.stderr.on('data', (d) => { logs.text += d; });
  env = { dir, inboundPort, ppPort, servers: [hpServer, or], child, logs, hp };
  await waitFor(() => /listening \(TLS\)/.test(logs.text) || /worker \d listening/.test(logs.text), 'the server to listen');
});

after(async () => {
  if (!env) return;
  env.child.kill('SIGKILL');
  for (const s of env.servers) s.closeAllConnections?.();
  await Promise.all(env.servers.map((s) => new Promise((r) => s.close(r))));
  rmSync(env.dir, { recursive: true, force: true });
});

async function waitFor(predicate, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = predicate();
    if (hit) return hit;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}\n${env?.logs.text ?? ''}`);
}

/** A TLS socket to the api port (behind a PROXY header naming CLIENT_IP) or to the plain port. */
async function tlsSocket({ api }) {
  const raw = net.connect(api ? env.ppPort : env.inboundPort, '127.0.0.1');
  await once(raw, 'connect');
  if (api) raw.write(`PROXY TCP4 ${CLIENT_IP} 10.0.0.5 51234 8445\r\n`);
  const secure = tls.connect({ socket: raw, servername: 'localhost', rejectUnauthorized: false });
  await once(secure, 'secureConnect');
  return secure;
}

/** One request whose request-target is `target`, exactly as given. */
async function send({ api = true, method = 'GET', target, body }) {
  const secure = await tlsSocket({ api });
  return new Promise((resolve, reject) => {
    // No agent: createConnection hands back the TLS socket itself.
    const req = https.request({ createConnection: () => secure, method, path: target, headers: { host: 'localhost', connection: 'close' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** An Upgrade request written by hand; resolves with everything the server answered before closing. */
async function upgrade({ api = true, target }) {
  const secure = await tlsSocket({ api });
  let buf = '';
  secure.on('data', (d) => { buf += d.toString('utf8'); });
  secure.on('error', () => {});
  secure.write(`GET ${target} HTTP/1.1\r\n${UPGRADE_HEADERS}`);
  await once(secure, 'close');
  return buf;
}

test('a request-target that is not origin-form is answered 400 by the enclave and never proxied', { skip: SKIP }, async () => {
  const { hp } = env;
  const before = hp.seen.length;
  for (const [method, target] of [
    ['GET', 'http://other-host.example/x'],
    ['GET', 'https://other-host.example/v1/models?limit=2'],
    ['GET', 'http://user:pass@other-host.example/x'],
    ['POST', 'http://other-host.example/x'],
    ['GET', 'http://localhost/v1/models'],
    ['OPTIONS', '*'],
  ]) {
    const r = await send({ method, target, body: method === 'POST' ? '{"a":1}' : undefined });
    assert.equal(r.status, 400, `${method} ${target}: ${r.text}`);
    assert.match(r.headers['content-type'], /^application\/json/);
    assert.deepEqual(JSON.parse(r.text), { error: { message: 'Bad request', code: 400 } }, `${method} ${target}`);
  }
  assert.deepEqual(hp.seen.slice(before), [], 'horse-power saw none of them');
});

test('a near-miss of an enclave route written in absolute-form keeps its 404', { skip: SKIP }, async () => {
  const { hp } = env;
  const before = hp.seen.length;
  for (const [method, target] of [
    ['POST', 'http://localhost/v1/chat/completions'],
    ['POST', 'http://other-host.example/v1/chat/completions/'],
    ['GET', 'http://localhost/health'],
  ]) {
    const r = await send({ method, target, body: method === 'POST' ? '{"a":1}' : undefined });
    assert.equal(r.status, 404, `${method} ${target}: ${r.text}`);
    assert.deepEqual(JSON.parse(r.text), { error: { message: 'Not found', code: 404 } }, `${method} ${target}`);
  }
  assert.deepEqual(hp.seen.slice(before), []);
});

test('an origin-form request is proxied as typed, query and fragment included', { skip: SKIP }, async () => {
  const { hp } = env;
  const before = hp.seen.length;
  const targets = ['/v1/models', '/v1/models?limit=2', '/v1/models?x=1#frag', '/v1/models?next=http://other-host.example/x'];
  for (const target of targets) {
    const r = await send({ target });
    assert.equal(r.status, 200, `${target}: ${r.text}`);
    assert.deepEqual(JSON.parse(r.text), { hp: true, method: 'GET', url: target });
  }
  const preflight = await send({ method: 'OPTIONS', target: '/v1/models' });
  assert.deepEqual(JSON.parse(preflight.text), { hp: true, method: 'OPTIONS', url: '/v1/models' });
  const seen = hp.seen.slice(before);
  assert.deepEqual(seen.map((s) => s.url), [...targets, '/v1/models']);
  for (const s of seen) {
    assert.equal(s.headers.host, 'localhost');
    assert.equal(s.headers['x-ppq-client-ip'], CLIENT_IP);
  }
});

test('an Upgrade whose request-target is not origin-form is refused with a 400; an origin-form one is proxied', { skip: SKIP }, async () => {
  const { hp } = env;
  const before = hp.upgrades.length;
  for (const target of ['http://other-host.example/ws/voice', 'http://user:pass@other-host.example/ws/voice', 'http://localhost/ws/transcribe']) {
    const answer = await upgrade({ target });
    assert.ok(answer.startsWith('HTTP/1.1 400 Bad Request\r\n'), `${target}: ${answer}`);
    assert.ok(answer.endsWith('{"error":"Bad Request"}'), `${target}: ${answer}`);
  }
  assert.deepEqual(hp.upgrades.slice(before), [], 'horse-power saw none of them');
  const answer = await upgrade({ target: '/ws/voice?x=1' });
  assert.ok(answer.startsWith('HTTP/1.1 403 Forbidden\r\n'), answer);
  assert.ok(answer.endsWith('denied'), answer);
  assert.deepEqual(hp.upgrades.slice(before).map((u) => u.url), ['/ws/voice?x=1']);
});

test('the plain port proxies nothing and answers as it did', { skip: SKIP }, async () => {
  const { hp } = env;
  const [seen, upgrades] = [hp.seen.length, hp.upgrades.length];
  for (const target of ['http://other-host.example/x', '/v1/models']) {
    const r = await send({ api: false, target });
    assert.equal(r.status, 404, `${target}: ${r.text}`);
    assert.deepEqual(JSON.parse(r.text), { error: { message: 'not found', code: 404 } }, target);
  }
  assert.equal((await send({ api: false, method: 'OPTIONS', target: '*' })).status, 204);
  assert.equal(await upgrade({ api: false, target: 'http://other-host.example/ws/voice' }), '');
  assert.equal(hp.seen.length, seen);
  assert.equal(hp.upgrades.length, upgrades);
});
