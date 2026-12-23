// The private relay announces its usage line as a trailer. Only an HTTP/1.1
// client can receive one: the answer must reach any other without the
// announcement, and settle as usual.
//
// Drives the real server against a fake backend and a fake Tinfoil router.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { TINFOIL_HOST } from '../src/tinfoil.mjs';

function haveOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'pipe' }); return true; } catch { return false; }
}
const SKIP = !haveOpenssl() && 'openssl not available';
const USAGE = 'prompt=3,completion=2,total=5,model=glm-5-2,cost_usd=0.0001';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

let env;

before(async () => {
  if (SKIP) return;
  const dir = mkdtempSync(join(tmpdir(), 'private-trailers-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=DNS:localhost,DNS:${TINFOIL_HOST}`,
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const creds = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const settles = [];
  const hp = https.createServer(creds, (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/enclave/settle') settles.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url !== '/enclave/authorize') return res.end('{}');
      res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: JSON.parse(raw).model, is_free: false, upstreams: [],
      }));
    });
  });
  const router = https.createServer(creds, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', trailer: 'X-Tinfoil-Usage-Metrics' });
      res.write('sealed-bytes');
      res.addTrailers({ 'X-Tinfoil-Usage-Metrics': USAGE });
      res.end();
    });
  });
  const [inboundPort, hpPort, routerPort] = await Promise.all([freePort(), freePort(), freePort()]);
  await Promise.all([listen(hp, hpPort), listen(router, routerPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort), TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_API_KEY: 'test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      TINFOIL_PORT: String(routerPort), TINFOIL_API_KEY: 'test-tinfoil-key',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { text: '' };
  child.stdout.on('data', (d) => { logs.text += d; });
  child.stderr.on('data', (d) => { logs.text += d; });
  env = { dir, servers: [hp, router], child, logs, inboundPort, settles };
  await waitFor(() => /listening \(TLS\)/.test(logs.text), 'the server to listen');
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
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}\n${env?.logs.text ?? ''}`);
}

/** One private request at the given HTTP version; resolves with the raw answer. */
function post(version) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port: env.inboundPort, rejectUnauthorized: false }, () => {
      socket.write(
        `POST /private/v1/chat/completions HTTP/${version}\r\nHost: x\r\nConnection: close\r\nContent-Length: 6\r\n` +
          'X-Credit-Id: 00000000-0000-4000-8000-000000000000\r\nX-Private-Model: private/glm-5-2\r\n' +
          `Ehbp-Encapsulated-Key: ${'ab'.repeat(32)}\r\n\r\nsealed`,
      );
    });
    let got = '';
    socket.on('data', (d) => { got += d.toString('latin1'); });
    socket.on('end', () => { socket.destroy(); resolve(got); });
    socket.on('error', reject);
  });
}

for (const [version, announced] of [['1.1', true], ['1.0', false], ['2.0', false]]) {
  test(`HTTP/${version}: the sealed stream is relayed and settled${announced ? ', usage as a trailer' : ', with no trailer announced'}`, { skip: SKIP }, async () => {
    const before = env.settles.length;
    const got = await post(version);
    assert.match(got, /^HTTP\/1\.1 200 /, got);
    assert.match(got, /sealed-bytes/);
    assert.equal(/^trailer:/im.test(got), announced);
    // Without a trailer, nothing follows the sealed bytes.
    if (!announced) assert.match(got, /\r\n\r\nsealed-bytes$/);
    await waitFor(() => env.settles.length > before, 'the settle');
    // The figures of the router's usage line (USAGE), not just their source:
    // a line that was never read settles as `upstream` too, with zero tokens.
    const settle = env.settles.at(-1);
    assert.equal(settle.usage_source, 'upstream');
    assert.equal(settle.input_tokens, 3);
    assert.equal(settle.output_tokens, 2);
    assert.equal(settle.served_model, 'glm-5-2');
    assert.equal(env.child.exitCode, null);
  });
}
