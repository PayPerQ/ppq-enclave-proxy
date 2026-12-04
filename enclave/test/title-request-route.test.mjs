// A title request (`x-ppq-intent: title`) is served from an allow-list of its
// own body, and the header reaches /enclave/authorize from chat completions
// only. horse-power #1492.
//
// Drives the real server against a fake backend and a fake OpenRouter that
// record what they are sent, like n-cap-route.test.mjs.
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
      authorizes.push({ body, requestId: req.headers['x-request-id'], intent: req.headers['x-ppq-intent'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, upstreams: [],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, authorizes, settles };
}

function fakeOpenRouter(tls) {
  const seen = [];
  const server = https.createServer(tls, async (req, res) => {
    const body = await readJson(req);
    seen.push({ body, requestId: JSON.stringify(body).match(/title-\d+/)?.[0] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'gen-c', object: 'chat.completion', model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, cost: 0.0001 } }));
  });
  return { server, seen };
}

let env;

before(async () => {
  if (SKIP) return;
  const dir = mkdtempSync(join(tmpdir(), 'title-req-'));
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
/** POST a body; resolves with the status and, on 200, what hp and the upstream were sent. */
function post(path, body, headers = {}) {
  const id = `title-${++seq}`;
  const payload = Buffer.from(JSON.stringify(typeof body === 'function' ? body(id) : body));
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port: env.inboundPort, path, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': payload.length,
        'x-credit-id': '00000000-0000-4000-8000-000000000000', 'x-request-id': id, ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        (async () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) return { status: res.statusCode, text, id };
          const authorize = await waitFor(() => env.hp.authorizes.find((a) => a.requestId === id), `the authorize for ${id}`);
          const sent = await waitFor(() => env.or.seen.find((s) => s.requestId === id), `the upstream body for ${id}`);
          return { status: 200, authorize, sent: sent.body, id };
        })().then(resolve, reject);
      });
    });
    r.on('error', reject);
    r.end(payload);
  });
}
const TITLE = { 'x-ppq-intent': 'title' };

test('a title request reaches the upstream as model, message text and an output limit only', { skip: SKIP }, async () => {
  const { status, authorize, sent, id } = await post('/v1/chat/completions', (id) => ({
    model: 'openai/gpt-4o-mini',
    messages: [{ role: 'user', content: [{ type: 'text', text: id }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
    max_tokens: 1,
    max_completion_tokens: 16000,
    n: 8,
    plugins: [{ id: 'web' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }],
    tool_choice: 'auto',
    reasoning: { effort: 'high' },
    response_format: { type: 'json_object' },
  }), TITLE);
  assert.equal(status, 200);
  assert.equal(authorize.intent, 'title', 'hp is told this is a title request');
  assert.equal(authorize.body.title_rebuilt, true, 'and that the body was rebuilt');
  assert.equal(authorize.body.max_tokens, 1);
  assert.equal('n' in authorize.body, false);
  assert.equal('reasoning_effort' in authorize.body, false);
  assert.equal(sent.max_tokens, 1);
  assert.deepEqual(sent.messages, [{ role: 'user', content: id }]);
  for (const k of ['max_completion_tokens', 'n', 'plugins', 'tools', 'tool_choice', 'reasoning', 'response_format']) {
    assert.equal(k in sent, false, `${k} must not reach the upstream`);
  }
});

test('a non-integer or missing output limit becomes the ceiling', { skip: SKIP }, async () => {
  for (const max_tokens of [0.5, '16', undefined]) {
    const { status, authorize, sent } = await post('/v1/chat/completions', (id) => ({
      model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: id }], max_tokens, max_completion_tokens: 16000,
    }), TITLE);
    assert.equal(status, 200);
    assert.equal(authorize.body.max_tokens, 32);
    assert.equal(sent.max_tokens, 32);
    assert.equal('max_completion_tokens' in sent, false);
  }
});

test('a title request with no message text is refused before authorize', { skip: SKIP }, async () => {
  const before = env.hp.authorizes.length;
  const { status } = await post('/v1/chat/completions', { model: 'openai/gpt-4o-mini', input: 'responses-style', max_output_tokens: 16000 }, TITLE);
  assert.equal(status, 400);
  assert.equal(env.hp.authorizes.length, before);
});

test('pii_redaction: true on a title request is refused, not dropped; false is served', { skip: SKIP }, async () => {
  const before = env.hp.authorizes.length;
  const refused = await post('/v1/chat/completions', (id) => ({
    model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: id }], max_tokens: 30, pii_redaction: true,
  }), TITLE);
  assert.equal(refused.status, 400);
  assert.match(refused.text, /pii_redaction_unsupported_endpoint/);
  assert.equal(env.hp.authorizes.length, before, 'nothing is authorized or sent upstream');
  const served = await post('/v1/chat/completions', (id) => ({
    model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: id }], max_tokens: 30, pii_redaction: false,
  }), TITLE);
  assert.equal(served.status, 200);
  assert.equal('pii_redaction' in served.sent, false);
});

test('control: without the header the body is forwarded as before and no intent reaches hp', { skip: SKIP }, async () => {
  const { status, authorize, sent } = await post('/v1/chat/completions', (id) => ({
    model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: id }], max_tokens: 500, n: 2,
  }));
  assert.equal(status, 200);
  assert.equal(authorize.intent, undefined);
  assert.equal('title_rebuilt' in authorize.body, false);
  assert.equal(sent.max_tokens, 500);
  assert.equal(sent.n, 2);
});

test('the header is not forwarded from the dialect routes', { skip: SKIP }, async () => {
  const before = env.hp.authorizes.length;
  await post('/v1/responses', (id) => ({ model: 'openai/gpt-4o-mini', input: id, max_output_tokens: 16 }), TITLE);
  await post('/v1/messages', (id) => ({ model: 'openai/gpt-4o-mini', max_tokens: 16, messages: [{ role: 'user', content: id }] }), TITLE);
  const seen = env.hp.authorizes.slice(before);
  assert.ok(seen.length >= 2, `both dialect requests reach authorize (saw ${seen.length})`);
  for (const a of seen) assert.equal(a.intent, undefined, 'x-ppq-intent must not reach hp from a dialect route');
  for (const a of seen) assert.equal('title_rebuilt' in a.body, false);
});
