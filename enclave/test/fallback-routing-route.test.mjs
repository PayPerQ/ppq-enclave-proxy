// A request is served only by the model hp authorized and priced: the
// caller's OpenRouter fallback routing (`models`, `fallbacks`, `route`) is
// dropped on every relay, while the rest of the body goes out unchanged.
//
// Drives the real server against a fake backend and a fake OpenRouter that
// records the body it is sent, like n-cap-route.test.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';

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
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); } });
  });
}

function fakeHp(tls) {
  const authorizes = [];
  const settles = [];
  const server = https.createServer(tls, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      authorizes.push({ body, requestId: req.headers['x-request-id'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: body.model === 'openrouter/free', upstreams: [],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, authorizes, settles };
}

// Records the body of every dialect. The answer only has to let the relay finish.
function fakeOpenRouter(tls) {
  const seen = [];
  const server = https.createServer(tls, async (req, res) => {
    const body = await readJson(req);
    seen.push({ body, requestId: JSON.stringify(body).match(/fallback-routing-\d+/)?.[0] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'gen-c', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, input_tokens: 3, output_tokens: 1, total_tokens: 4, cost: 0.0001 },
    }));
  });
  return { server, seen };
}

let env;

before(async () => {
  if (SKIP) return;
  const dir = mkdtempSync(join(tmpdir(), 'fallback-routing-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const or = fakeOpenRouter(tls);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENROUTER_API_KEY: 'test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { text: '' };
  child.stdout.on('data', (d) => { logs.text += d; });
  child.stderr.on('data', (d) => { logs.text += d; });
  env = { dir, hp, or, child, logs, inboundPort };
  await waitFor(() => /listening \(TLS\)/.test(logs.text) || /worker \d listening/.test(logs.text), 'the server to listen');
});

after(async () => {
  if (!env) return;
  env.child.kill('SIGKILL');
  for (const s of [env.hp.server, env.or.server]) s.closeAllConnections?.();
  await Promise.all([env.hp.server, env.or.server].map((s) => new Promise((r) => s.close(r))));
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

let seq = 0;
/** POST a body to one relay; resolves with the authorize body and the upstream body. */
async function relay(path, build) {
  const id = `fallback-routing-${++seq}`;
  const payload = Buffer.from(JSON.stringify({
    model: 'vendor/authorized',
    models: ['vendor/other-a'],
    fallbacks: [{ model: 'vendor/other-b' }],
    route: 'fallback',
    max_tokens: 50,
    ...build(id),
  }));
  await new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port: env.inboundPort, path, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': payload.length,
        'x-api-key': 'ppq-test-key', 'x-query-source': 'api', 'x-request-id': id,
      },
    }, (res) => { res.resume(); res.on('end', resolve); res.on('error', reject); });
    r.on('error', reject);
    r.end(payload);
  });
  const authorize = await waitFor(() => env.hp.authorizes.find((a) => a.requestId === id), `the authorize for ${id}`);
  const sent = await waitFor(() => env.or.seen.find((s) => s.requestId === id), `the upstream body for ${id}`);
  return { authorize: authorize.body, sent: sent.body };
}

const messages = (id) => ({ messages: [{ role: 'user', content: id }] });

for (const [path, build] of [
  ['/v1/chat/completions', messages],
  ['/v1/messages', messages],
  ['/v1/responses', (id) => ({ input: id, max_tokens: undefined, max_output_tokens: 50 })],
]) {
  for (const model of ['vendor/authorized', 'openrouter/free']) {
    test(`${path}: ${model} is served only by the authorized model`, { skip: SKIP }, async () => {
      const { authorize, sent } = await relay(path, (id) => ({ ...build(id), model }));
      assert.equal(authorize.model, model);
      assert.equal(sent.model, model);
      for (const key of ['models', 'fallbacks', 'route']) {
        assert.equal(key in sent, false, `${key} must not leave the enclave`);
      }
    });
  }
}

for (const [path, build, kept] of [
  ['/v1/chat/completions', messages, { type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
  ['/v1/messages', messages, { name: 'read', input_schema: { type: 'object' } }],
  ['/v1/responses', (id) => ({ input: id, max_tokens: undefined, max_output_tokens: 50 }), { type: 'function', name: 'read', parameters: { type: 'object' } }],
]) {
  for (const model of ['vendor/authorized', 'openrouter/free']) {
    test(`${path}: ${model} goes out without the server tools the enclave does not offer`, { skip: SKIP }, async () => {
      const tools = [kept, { type: 'openrouter:advisor' }, { type: 'openrouter:subagent' }, { type: 'advisor_20260301', name: 'advisor' }];
      const { sent } = await relay(path, (id) => ({ ...build(id), model, tools }));
      assert.deepEqual(sent.tools, [kept]);
    });
  }
}

test('the caller keeps its provider preferences on a paid request', { skip: SKIP }, async () => {
  const provider = { order: ['host-a'], allow_fallbacks: false };
  const { sent } = await relay('/v1/messages', (id) => ({ ...messages(id), provider }));
  // The enclave adds its own `ignore` list beside them
  assert.deepEqual(sent.provider.order, ['host-a']);
  assert.equal(sent.provider.allow_fallbacks, false);
});
