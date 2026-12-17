// A request that asks for reasoning off, sent to a model that cannot turn it
// off, end to end: hp marks each candidate with the lowest effort it accepts
// (`reasoning_off_as`), and that is the effort on the wire, on the direct leg
// and on the OpenRouter leg alike. A candidate without the mark is sent the
// caller's own directive, as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';

function haveOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'pipe' }); return true; } catch { return false; }
}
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


const SLUG = 'openai/gpt-5-nano';
const AZURE_HOST = 'ppq-foundry.services.ai.azure.com';
const AZURE_PATH = '/openai/v1/responses';

// One model per routing case; the fake hp answers by the model requested.
const CASES = {
  // Azure accepts `minimal`, OpenRouter too.
  'openai/gpt-5-nano': { deployment: 'gpt-5-nano', azure: 'minimal', openrouter: 'minimal' },
  // Azure's floor differs from OpenRouter's.
  'openai/gpt-6-astra': { deployment: 'gpt-6-astra', azure: 'low', openrouter: 'minimal' },
  // Azure is down: the OpenRouter leg serves.
  'openai/gpt-5-mini': { deployment: 'gpt-5-mini', azure: 'minimal', openrouter: 'minimal' },
  // hp named no floor (a model that honours "none", or an older hp).
  'openai/gpt-5.5': { deployment: 'gpt-5.5' },
  // No floor and Azure down: OpenRouter gets the caller's directive.
  'openai/gpt-5.4': { deployment: 'gpt-5.4' },
  // Azure down with UNEQUAL floors: each leg must get its own.
  'openai/gpt-5.1-codex': { deployment: 'gpt-5.1-codex', azure: 'low', openrouter: 'minimal' },
  // Azure down, only Azure marked: OpenRouter gets the caller's directive.
  'openai/gpt-5.2-codex': { deployment: 'gpt-5.2-codex', azure: 'low' },
  // A value outside the vocabulary is ignored, not forwarded.
  'openai/gpt-5.2': { deployment: 'gpt-5.2', azure: 'medium', openrouter: 'xhigh' },
};

function fakeHp({ key, cert }) {
  const settles = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      const c = CASES[body.model];
      const row = { upstream_model: c.deployment, or_slug: body.model, supports_tools: true, supports_image_input: true, context_length: 400000, tier: 'default' };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, web_search: false, max_tokens_cap: 5000,
        provider_directive: null,
        upstreams: [
          { provider: 'azure', api_style: 'openai-responses', host: AZURE_HOST, path: AZURE_PATH, key_ref: 'foundry', ...row, ...(c.azure ? { reasoning_off_as: c.azure } : {}) },
          { provider: 'openrouter', api_style: 'openai', host: 'openrouter.ai', path: '/api/v1/chat/completions', key_ref: 'openrouter', upstream_model: body.model, ...(c.openrouter ? { reasoning_off_as: c.openrouter } : {}) },
        ],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles };
}

// Deployments the fake Azure answers 503 for, so the OpenRouter leg serves.
const AZURE_DOWN = new Set(['gpt-5-mini', 'gpt-5.4', 'gpt-5.2', 'gpt-5.1-codex', 'gpt-5.2-codex']);

const evt = (ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
const USAGE = { input_tokens: 11, output_tokens: 16, total_tokens: 27, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 9 } };

/** Azure: an AZURE_DOWN deployment answers 503, any other streams a Responses answer. */
function fakeAzure({ key, cert }) {
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, body });
    if (AZURE_DOWN.has(body.model)) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"unavailable"}}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const f of [
      { type: 'response.created', response: { id: 'resp_1', model: body.model, status: 'in_progress', usage: null } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'pong' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'pong', annotations: [] }] } },
      { type: 'response.completed', response: { id: 'resp_1', model: body.model, status: 'completed', usage: USAGE } },
    ]) res.write(evt(f));
    res.end();
  });
  return { server, seen };
}

/** OpenRouter: a one-chunk chat stream with usage. */
function fakeOpenRouter({ key, cert }) {
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'gen-1', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'gen-1', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 16, total_tokens: 27, cost: 0.0001 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return { server, seen };
}

function post(port, path, body, headers = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-api-key': 'ppq-test-key', 'x-query-source': 'api', ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end(payload);
  });
}

async function waitFor(predicate, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = predicate();
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}


test('reasoning off on a model that cannot turn it off: each leg is sent the effort hp named for it', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reasoning-off-floor-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=DNS:localhost,DNS:${AZURE_HOST}`,
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  const [inboundPort, hpPort, orPort, azPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const or = fakeOpenRouter(tls);
  const az = fakeAzure(tls);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(az.server, azPort)]);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      FOUNDRY_PORT: String(azPort), FOUNDRY_API_KEY: 'foundry-test-key',
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const messages = [{ role: 'user', content: 'ping' }];
  let n = 0;
  /** Send one chat request; returns what Azure and OpenRouter were sent for it. */
  const send = async (model, extra) => {
    const azBefore = az.seen.length;
    const orBefore = or.seen.length;
    const id = `req-${++n}`;
    const out = await post(inboundPort, '/v1/chat/completions', { model, stream: true, max_tokens: 2000, messages, ...extra }, { 'x-request-id': id });
    assert.equal(out.status, 200, `${model} ${JSON.stringify(extra)}: ${out.body}\n${logs}`);
    const settle = await waitFor(() => hp.settles.find((s) => s.request_id === id), `the settle of ${id}\n${logs}`);
    return { azure: az.seen.slice(azBefore).map((s) => s.body), openrouter: or.seen.slice(orBefore).map((s) => s.body), settle, sentAs: out.headers['ppq-reasoning-effort'] };
  };
  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    // Direct leg, every spelling of "off": Azure is sent the floor and serves.
    for (const extra of [
      { reasoning_effort: 'none' },
      { reasoning: { effort: 'none' } },
      { reasoning: { enabled: false } },
      { reasoning: { enabled: false }, reasoning_effort: 'high' },
    ]) {
      const got = await send('openai/gpt-5-nano', extra);
      assert.equal(got.azure.length, 1, JSON.stringify(extra));
      assert.deepEqual(got.azure[0].reasoning?.effort, 'minimal', `${JSON.stringify(extra)} → ${JSON.stringify(got.azure[0].reasoning)}`);
      assert.equal(got.openrouter.length, 0, 'OpenRouter was not needed');
      assert.equal(got.settle.provider, 'azure');
      assert.equal(got.sentAs, 'minimal', 'the response says which effort was sent');
    }

    // The floor is the candidate's own: `low` where hp says so.
    const astra = await send('openai/gpt-6-astra', { reasoning_effort: 'none' });
    assert.equal(astra.azure[0].reasoning?.effort, 'low');
    assert.equal(astra.settle.provider, 'azure');
    assert.equal(astra.sentAs, 'low');

    // A request that does not ask for "off" is sent as it came.
    const high = await send('openai/gpt-5-nano', { reasoning_effort: 'high' });
    assert.equal(high.azure[0].reasoning?.effort, 'high');
    assert.equal(high.sentAs, undefined, 'no header when nothing was rewritten');
    const unset = await send('openai/gpt-5-nano', {});
    assert.equal(unset.azure[0].reasoning?.effort, undefined);
    assert.equal(unset.sentAs, undefined);

    // OpenRouter leg (Azure down): the same rewrite, in OpenRouter's own shape.
    const legacy = await send('openai/gpt-5-mini', { reasoning_effort: 'none' });
    assert.equal(legacy.azure.length, 1, 'Azure was tried first');
    assert.equal(legacy.azure[0].reasoning?.effort, 'minimal');
    assert.equal(legacy.openrouter.length, 1);
    assert.equal(legacy.openrouter[0].reasoning_effort, 'minimal');
    assert.equal(legacy.openrouter[0].reasoning, undefined);
    assert.equal(legacy.settle.provider, 'openrouter');

    const object = await send('openai/gpt-5-mini', { reasoning: { enabled: false, exclude: true } });
    assert.deepEqual(object.openrouter[0].reasoning, { exclude: true, effort: 'minimal' });
    assert.equal('reasoning_effort' in object.openrouter[0], false);

    const orHigh = await send('openai/gpt-5-mini', { reasoning: { effort: 'high' } });
    assert.deepEqual(orHigh.openrouter[0].reasoning, { effort: 'high' });

    // Unequal floors across a fallback: Azure is sent its `low`, fails, and
    // OpenRouter is sent its own `minimal`, not Azure's.
    const unequal = await send('openai/gpt-5.1-codex', { reasoning_effort: 'none' });
    assert.equal(unequal.azure[0].reasoning?.effort, 'low');
    assert.equal(unequal.openrouter[0].reasoning_effort, 'minimal');
    assert.equal(unequal.settle.provider, 'openrouter');
    assert.equal(unequal.sentAs, 'minimal', 'the header names the effort of the leg that ANSWERED');
    const unequalObject = await send('openai/gpt-5.1-codex', { reasoning: { enabled: false } });
    assert.equal(unequalObject.azure[0].reasoning?.effort, 'low');
    assert.deepEqual(unequalObject.openrouter[0].reasoning, { effort: 'minimal' });

    // Only Azure marked: the unmarked OpenRouter fallback gets the original.
    const orUnmarked = await send('openai/gpt-5.2-codex', { reasoning_effort: 'none' });
    assert.equal(orUnmarked.azure[0].reasoning?.effort, 'low');
    assert.equal(orUnmarked.openrouter[0].reasoning_effort, 'none');
    assert.equal(orUnmarked.sentAs, undefined, 'Azure was sent `low` but OpenRouter answered, as asked');

    // No floor from hp: both legs get the caller's own directive, as before.
    const honoured = await send('openai/gpt-5.5', { reasoning_effort: 'none' });
    assert.equal(honoured.azure[0].reasoning?.effort, 'none');
    assert.equal(honoured.sentAs, undefined);
    const passthrough = await send('openai/gpt-5.4', { reasoning_effort: 'none' });
    assert.equal(passthrough.azure[0].reasoning?.effort, 'none');
    assert.equal(passthrough.openrouter[0].reasoning_effort, 'none');

    // A floor outside the vocabulary names nothing.
    const bogus = await send('openai/gpt-5.2', { reasoning_effort: 'none' });
    assert.equal(bogus.azure[0].reasoning?.effort, 'none');
    assert.equal(bogus.openrouter[0].reasoning_effort, 'none');
  } finally {
    child.kill('SIGKILL');
    await Promise.all([hp.server, or.server, az.server].map((s) => new Promise((r) => s.close(r))));
    rmSync(dir, { recursive: true, force: true });
  }
});
