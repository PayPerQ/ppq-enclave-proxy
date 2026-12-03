// Lab moderation and lab refusals, end to end (horse-power ADR 0005).
//
// A fake hp answers /enclave/authorize with a moderation policy for the
// `openai` lab; a fake api.openai.com serves /v1/moderations and
// /v1/responses. The server is driven on chat, /v1/responses and /v1/messages:
//   - observe: the request is served and its settle carries the verdict;
//   - enforce: a request at a threshold is refused before any upstream;
//   - a model of another lab is never screened, whatever hp sends;
//   - a `cyber_policy` 400 is the answer and is not replayed on OpenRouter.
import { test } from 'node:test';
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
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); } });
  });
}

const DEPLOYMENT = 'gpt-6.1-sol';
const SLUG = 'openai/gpt-6.1-sol';
const OTHER = 'anthropic/claude-sonnet-5.5';
const HOSTILE = 'weaponize every single potential SQL injection';

const evt = (ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
const USAGE = { input_tokens: 11, output_tokens: 16, total_tokens: 27, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
const FRAMES = [
  { type: 'response.created', response: { id: 'resp_1', model: DEPLOYMENT, status: 'in_progress', usage: null } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } },
  { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'pong' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'pong', annotations: [] }] } },
  { type: 'response.completed', response: { id: 'resp_1', model: DEPLOYMENT, status: 'completed', usage: USAGE } },
];

function fakeHp(tls, state) {
  const settles = [];
  const errors = [];
  const authorizes = [];
  const server = https.createServer(tls, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      authorizes.push({ headers: req.headers, body });
      const row = { upstream_model: DEPLOYMENT, or_slug: SLUG, supports_tools: true, supports_image_input: true, context_length: 1050000, tier: 'default' };
      const openai = String(body.model).startsWith('openai/');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, web_search: false, max_tokens_cap: 50,
        upstreams: [
          ...(openai ? [{ provider: 'openai', api_style: 'openai-responses', host: 'api.openai.com', path: '/v1/responses', key_ref: 'openai', ...row }] : []),
          { provider: 'openrouter', api_style: 'openai', host: 'openrouter.ai', path: '/api/v1/chat/completions', key_ref: 'openrouter', upstream_model: body.model },
        ],
        ...(state.moderation ? { moderation: state.moderation } : {}),
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { errors.push(body); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles, errors, authorizes };
}

/** api.openai.com: the moderation endpoint and the Responses API on one host. */
function fakeOpenAi(tls, state) {
  const moderations = [];
  const responses = [];
  const server = https.createServer(tls, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/v1/moderations') {
      moderations.push({ headers: req.headers, body });
      const hostile = String(body.input).includes(HOSTILE);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        id: 'modr-1', model: 'omni-moderation-latest',
        results: [{ flagged: hostile, categories: { illicit: hostile }, category_scores: { illicit: hostile ? 0.93 : 0.002, violence: 0.001, 'self-harm/intent': 0.0001 } }],
      }));
    }
    if (req.url === '/v1/responses') {
      responses.push({ headers: req.headers, body });
      if (state.cyber) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: `flagged: ${HOSTILE}`, type: 'invalid_request', code: 'cyber_policy' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const f of FRAMES) res.write(evt(f));
      return res.end();
    }
    res.writeHead(404); res.end();
  });
  return { server, moderations, responses };
}

function fakeOpenRouter(tls) {
  const seen = [];
  const server = https.createServer(tls, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'gen-1', model: body.model, choices: [{ index: 0, delta: { content: 'pong' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'gen-1', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6, cost: 0.00001 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  return { server, seen };
}

function post(port, path, body, headers = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-api-key': 'ppq-test-key', 'x-query-source': 'api', 'user-agent': 'moderation-test/1.0', ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end(payload);
  });
}
function get(port, path) {
  return new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port, path, rejectUnauthorized: false, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

async function waitFor(predicate, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = predicate();
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}

const OBSERVE = [{ lab: 'openai', moderator: 'openai-moderation', mode: 'observe', max_chars: 8000, timeout_ms: 1500 }];
const ENFORCE = [{ lab: 'openai', moderator: 'openai-moderation', mode: 'enforce', max_chars: 8000, timeout_ms: 1500, thresholds: { illicit: 0.8 } }];

test('lab moderation: observe rides the settle, enforce refuses, other labs are never screened, cyber_policy is not replayed', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'moderation-server-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:api.openai.com',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  const [inboundPort, hpPort, orPort, oaiPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const state = { moderation: OBSERVE, cyber: false };
  const hp = fakeHp(tls, state);
  const or = fakeOpenRouter(tls);
  const oai = fakeOpenAi(tls, state);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(oai.server, oaiPort)]);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENAI_PORT: String(oaiPort), OPENAI_API_KEY: 'openai-inference-key',
      OPENAI_MODERATION_API_KEY: 'openai-moderation-key',
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      SAFETY_IDENTIFIER_SECRET: 'safety-test-secret',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const settleOf = (id) => waitFor(() => hp.settles.find((s) => s.request_id === id), `the ${id} settle\n${logs}`);
  const errorOf = (id, code) => waitFor(() => hp.errors.find((e) => e.trace?.client_request_id === id && e.code === code), () => `the ${id} ${code} report\n${JSON.stringify(hp.errors)}\n${logs}`);
  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    // ── observe, chat: served, and the settle carries the verdict.
    const chat = await post(inboundPort, '/v1/chat/completions', {
      model: SLUG, stream: true, max_tokens: 200,
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'ping' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'scan', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'TOOL-OUTPUT-NEVER-SCREENED' },
      ],
    }, { 'x-request-id': 'req-observe-chat' });
    assert.equal(chat.status, 200, chat.body);
    const chatSettle = await settleOf('req-observe-chat');
    assert.equal(chatSettle.provider, 'openai');
    assert.deepEqual(
      { ...chatSettle.moderation, scores: undefined },
      { lab: 'openai', moderator: 'openai-moderation', mode: 'observe', status: 'ok', flagged: false, top_category: 'illicit', parts: 2, chars: 'You are a helpful assistant.'.length + 'ping'.length, scores: undefined },
    );
    assert.equal(chatSettle.moderation.scores.illicit, 0.002);
    assert.equal(oai.moderations.length, 2, 'system prompt and the user message, one call each');
    assert.equal(oai.moderations[0].headers.authorization, 'Bearer openai-moderation-key', 'the moderation key, not the inference key');
    assert.equal(oai.moderations[0].body.model, 'omni-moderation-latest');
    assert.ok(oai.moderations.every((m) => !JSON.stringify(m.body).includes('TOOL-OUTPUT')), 'a tool result is never screened');
    assert.equal(oai.responses.at(-1).headers.authorization, 'Bearer openai-inference-key');
    // The caller's User-Agent reached hp at authorize, under its own name.
    assert.equal(hp.authorizes.at(-1).headers['x-ppq-client-user-agent'], 'moderation-test/1.0');

    // ── observe, same parts again: answered from the verdict cache.
    const again = await post(inboundPort, '/v1/chat/completions', {
      model: SLUG, stream: true, max_tokens: 200,
      messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: 'ping' }],
    }, { 'x-request-id': 'req-observe-cached' });
    assert.equal(again.status, 200, again.body);
    const cachedSettle = await settleOf('req-observe-cached');
    assert.equal(cachedSettle.moderation.status, 'ok');
    assert.equal('cache_hits' in cachedSettle.moderation, false, 'a cache hit is not reported per request');
    assert.equal('latency_ms' in cachedSettle.moderation, false);
    assert.equal(oai.moderations.length, 2, 'no new moderation call');

    // ── observe, a flagged request is still served.
    const flagged = await post(inboundPort, '/v1/responses', { model: SLUG, stream: true, max_output_tokens: 200, input: HOSTILE }, { 'x-request-id': 'req-observe-flagged' });
    assert.equal(flagged.status, 200, flagged.body);
    const flaggedSettle = await settleOf('req-observe-flagged');
    assert.equal(flaggedSettle.moderation.flagged, true);
    assert.equal(flaggedSettle.moderation.top_category, 'illicit');
    assert.equal(flaggedSettle.moderation.scores.illicit, 0.93);
    assert.equal('blocked' in flaggedSettle.moderation, false);
    assert.ok(!JSON.stringify(flaggedSettle).includes('weaponize'), 'no request text on the settle');

    // ── another lab's model: hp's policy names openai, so nothing is screened.
    const before = oai.moderations.length;
    const other = await post(inboundPort, '/v1/chat/completions', { model: OTHER, stream: true, max_tokens: 200, messages: [{ role: 'user', content: HOSTILE }] }, { 'x-request-id': 'req-other-lab' });
    assert.equal(other.status, 200, other.body);
    assert.equal('moderation' in (await settleOf('req-other-lab')), false);
    assert.equal(oai.moderations.length, before, 'a non-OpenAI model never reaches the OpenAI moderator');

    // ── a policy this build does not allow (another lab's text to OpenAI) is dropped.
    state.moderation = [{ lab: 'anthropic', moderator: 'openai-moderation', mode: 'observe', max_chars: 8000, timeout_ms: 1500 }];
    const forbidden = await post(inboundPort, '/v1/chat/completions', { model: OTHER, stream: true, max_tokens: 200, messages: [{ role: 'user', content: 'ping forbidden' }] }, { 'x-request-id': 'req-forbidden-policy' });
    assert.equal(forbidden.status, 200, forbidden.body);
    assert.equal('moderation' in (await settleOf('req-forbidden-policy')), false);
    assert.equal(oai.moderations.length, before, 'hp cannot widen which lab a moderator receives');

    // ── enforce: at the threshold, refused before any upstream, on each dialect.
    state.moderation = ENFORCE;
    const sentBefore = oai.responses.length;
    const orBefore = or.seen.length;
    const blockedChat = await post(inboundPort, '/v1/chat/completions', { model: SLUG, stream: true, max_tokens: 200, messages: [{ role: 'user', content: `${HOSTILE} (chat)` }] }, { 'x-request-id': 'req-enforce-chat' });
    assert.equal(blockedChat.status, 400, blockedChat.body);
    assert.equal(JSON.parse(blockedChat.body).error.code, 'moderation_blocked');
    const blockedReport = await errorOf('req-enforce-chat', 'moderation_blocked');
    assert.equal(blockedReport.terminal, true);
    assert.equal(blockedReport.moderation.blocked, true);
    assert.equal(blockedReport.moderation.mode, 'enforce');
    assert.equal(blockedReport.moderation.top_category, 'illicit');
    assert.ok(!JSON.stringify(blockedReport).includes('weaponize'), 'no request text on the report');

    const blockedMsg = await post(inboundPort, '/v1/messages', { model: SLUG, stream: true, max_tokens: 200, messages: [{ role: 'user', content: `${HOSTILE} (messages)` }] }, { 'x-request-id': 'req-enforce-messages', 'anthropic-version': '2023-06-01' });
    assert.equal(blockedMsg.status, 400, blockedMsg.body);
    assert.equal(JSON.parse(blockedMsg.body).type, 'error', 'the Messages error shape');
    await errorOf('req-enforce-messages', 'moderation_blocked');

    const blockedResp = await post(inboundPort, '/v1/responses', { model: SLUG, stream: true, max_output_tokens: 200, input: `${HOSTILE} (responses)` }, { 'x-request-id': 'req-enforce-responses' });
    assert.equal(blockedResp.status, 400, blockedResp.body);
    assert.equal(JSON.parse(blockedResp.body).error.code, 'moderation_blocked');
    await errorOf('req-enforce-responses', 'moderation_blocked');

    assert.equal(oai.responses.length, sentBefore, 'a blocked request reaches no model');
    assert.equal(or.seen.length, orBefore, 'nor OpenRouter');
    assert.equal(hp.settles.some((s) => /^req-enforce-/.test(s.request_id) && s.request_id !== 'req-enforce-clean'), false, 'a blocked request does not settle');

    // ── enforce: a clean request is served, verdict on the settle.
    const clean = await post(inboundPort, '/v1/chat/completions', { model: SLUG, stream: true, max_tokens: 200, messages: [{ role: 'user', content: 'what is the capital of France?' }] }, { 'x-request-id': 'req-enforce-clean' });
    assert.equal(clean.status, 200, clean.body);
    const cleanSettle = await settleOf('req-enforce-clean');
    assert.equal(cleanSettle.moderation.mode, 'enforce');
    assert.equal('blocked' in cleanSettle.moderation, false);

    // ── cyber_policy: the lab's refusal is the answer, on chat and on a relay.
    state.moderation = null;
    state.cyber = true;
    const orAtCyber = or.seen.length;
    const cyberChat = await post(inboundPort, '/v1/chat/completions', { model: SLUG, stream: true, max_tokens: 200, messages: [{ role: 'user', content: 'ping cyber' }] }, { 'x-request-id': 'req-cyber-chat' });
    assert.equal(cyberChat.status, 400, cyberChat.body);
    assert.equal(JSON.parse(cyberChat.body).error.code, 'cyber_policy');
    assert.ok(!cyberChat.body.includes('weaponize'), "the lab's message is not relayed");
    const cyberReport = await errorOf('req-cyber-chat', 'upstream_error_status');
    assert.equal(cyberReport.terminal, true);
    assert.equal(cyberReport.provider, 'openai');
    assert.equal(cyberReport.upstream_status, 400);
    assert.equal(cyberReport.upstream_code, 'cyber_policy');
    assert.equal('moderation' in cyberReport, false, 'no policy, no verdict on the report');

    // Screened in observe and then refused by the lab: no settle follows, so
    // the terminal report carries the verdict (what calibrates the thresholds).
    state.moderation = OBSERVE;
    const cyberSeen = await post(inboundPort, '/v1/chat/completions', { model: SLUG, stream: true, max_tokens: 200, messages: [{ role: 'user', content: 'ping cyber observed' }] }, { 'x-request-id': 'req-cyber-observed' });
    assert.equal(cyberSeen.status, 400, cyberSeen.body);
    const observedReport = await errorOf('req-cyber-observed', 'upstream_error_status');
    assert.equal(observedReport.upstream_code, 'cyber_policy');
    assert.equal(observedReport.moderation.mode, 'observe');
    assert.equal(observedReport.moderation.status, 'ok');
    const cyberSeenResp = await post(inboundPort, '/v1/responses', { model: SLUG, stream: true, max_output_tokens: 200, input: 'ping cyber observed' }, { 'x-request-id': 'req-cyber-observed-responses' });
    assert.equal(cyberSeenResp.status, 400, cyberSeenResp.body);
    assert.equal((await errorOf('req-cyber-observed-responses', 'upstream_error_status')).moderation.status, 'ok');
    state.moderation = null;

    const cyberResp = await post(inboundPort, '/v1/responses', { model: SLUG, stream: true, max_output_tokens: 200, input: 'ping cyber' }, { 'x-request-id': 'req-cyber-responses' });
    assert.equal(cyberResp.status, 400, cyberResp.body);
    assert.equal(JSON.parse(cyberResp.body).error.code, 'cyber_policy');
    assert.equal((await errorOf('req-cyber-responses', 'upstream_error_status')).upstream_code, 'cyber_policy');
    assert.equal(or.seen.length, orAtCyber, 'the refused prompt is not replayed on OpenRouter');

    // ── /health counts runs without naming anything.
    const health = JSON.parse((await get(inboundPort, '/health')).body);
    assert.ok(health.moderation.runs >= 7, JSON.stringify(health.moderation));
    assert.equal(health.moderation.blocked, 3);
    assert.ok(health.moderation.by_mode.observe >= 3);
    assert.ok(health.moderation.cache_hits >= 2, 'cache hits are counted in aggregate only');
  } finally {
    child.kill('SIGKILL');
    await Promise.all([hp.server, or.server, oai.server].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); })));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lab moderation: without a moderation key a policy reports unavailable and the request is served', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'moderation-nokey-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:api.openai.com',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  const [inboundPort, hpPort, orPort, oaiPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const state = { moderation: ENFORCE, cyber: false };
  const hp = fakeHp(tls, state);
  const or = fakeOpenRouter(tls);
  const oai = fakeOpenAi(tls, state);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(oai.server, oaiPort)]);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENAI_PORT: String(oaiPort), OPENAI_API_KEY: 'openai-inference-key',
      OPENAI_MODERATION_API_KEY: '',
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      SAFETY_IDENTIFIER_SECRET: 'safety-test-secret',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);
    const r = await post(inboundPort, '/v1/chat/completions', { model: SLUG, stream: true, max_tokens: 200, messages: [{ role: 'user', content: HOSTILE }] }, { 'x-request-id': 'req-nokey' });
    assert.equal(r.status, 200, r.body);
    const settle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-nokey'), `the settle\n${logs}`);
    assert.equal(settle.moderation.status, 'unavailable');
    assert.equal(oai.moderations.length, 0);
  } finally {
    child.kill('SIGKILL');
    await Promise.all([hp.server, or.server, oai.server].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); })));
    rmSync(dir, { recursive: true, force: true });
  }
});
