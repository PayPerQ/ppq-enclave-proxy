// horse-power #1758: Claude on Vertex's Anthropic publisher endpoint, behind
// Anthropic first-party. End to end (the real server against a fake
// horse-power, Google token endpoint, Vertex, Anthropic and OpenRouter): the
// minted token as a Bearer, the model in the path and not in the body, the
// verb that follows `stream`, `anthropic_version` in the body, the beta
// allow-list, the settle under `vertex-claude`, and the walk to OpenRouter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';
import { splitReceipt } from './receiptLines.mjs';
import { buildAnthropicRequest } from '../src/anthropic.mjs';
import { checkBinding, checkProviderBinding } from '../src/upstreamBinding.mjs';
import { evaluateDirectEligibility } from '../src/eligibility.mjs';
import { MESSAGES_DIALECT } from '../src/messages.mjs';
import { toVertexClaudeBody, unsupportedVertexBeta, vertexClaudePath, VERTEX_CLAUDE_BETAS } from '../src/vertexClaude.mjs';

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

const MODEL_ID = 'claude-opus-5-6';
const SLUG = 'anthropic/claude-opus-5.6';
const VERTEX_HOST = 'aiplatform.googleapis.com';
const BASE = '/v1/projects/test-project-1/locations/global/publishers/anthropic/models/';
const PATH = `${BASE}${MODEL_ID}:rawPredict`;
const STREAM_PATH = `${BASE}${MODEL_ID}:streamRawPredict`;

const ROW = { or_slug: SLUG, supports_tools: true, supports_image_input: true, context_length: 1000000, tier: 'default' };
const ANTHROPIC = { provider: 'anthropic', api_style: 'anthropic', host: 'api.anthropic.com', path: '/v1/messages', key_ref: 'anthropic', upstream_model: MODEL_ID, ...ROW };
const VERTEX = { provider: 'vertex-claude', api_style: 'anthropic', host: VERTEX_HOST, path: PATH, key_ref: 'vertex', upstream_model: MODEL_ID, ...ROW };
const OPENROUTER = { provider: 'openrouter', api_style: 'openai', host: 'openrouter.ai', path: '/api/v1/chat/completions', key_ref: 'openrouter', upstream_model: SLUG };

/** Fake horse-power: Anthropic, then Vertex, then OpenRouter. `vertex` may be replaced per test. */
function fakeHp({ key, cert }) {
  const settles = [];
  const errors = [];
  const state = { vertex: VERTEX };
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, web_search: false, max_tokens_cap: 50,
        provider_directive: null,
        upstreams: [ANTHROPIC, state.vertex, OPENROUTER],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { errors.push(body); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles, errors, state };
}

/** Fake Google token endpoint: every mint succeeds. */
function fakeOAuth({ key, cert }) {
  const state = { minted: 0 };
  const server = https.createServer({ key, cert }, async (req, res) => {
    await readJson(req);
    state.minted += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'minted-token', expires_in: 3600 }));
  });
  return { server, state };
}

const sse = (ev) => `data: ${JSON.stringify(ev)}\n\n`;
// Vertex answers Anthropic's own frames and usage, with `msg_vrtx_` ids and
// the undated model id.
const START = (id, model) => ({ type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2 } } } });
const END = [
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
];
const JSON_ANSWER = (id, model) => ({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } });
const OR_START = { type: 'message_start', message: { id: 'gen-1790000000-m1', type: 'message', role: 'assistant', content: [], model: SLUG, provider: 'Google', stop_reason: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 } } };
const OR_END = [
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3, cost: 0.00021 } },
  { type: 'message_stop' },
];
const DELTAS = [
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
  { type: 'content_block_stop', index: 0 },
];

/**
 * A fake Messages upstream. `accepts(req, body)` says whether the request is
 * one the real endpoint would take; `mode` other than 'serve' is the status
 * it refuses with.
 */
function fakeMessagesApi({ key, cert }, { id, accepts }) {
  let mode = 'serve';
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, headers: req.headers, body });
    if (mode !== 'serve') {
      res.writeHead(mode, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'refused' } }));
    }
    const problem = accepts(req, body);
    if (problem) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: problem } }));
    }
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(JSON_ANSWER(id, MODEL_ID)));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse(START(id, MODEL_ID)));
    for (const d of DELTAS) res.write(sse(d));
    for (const e of END) res.write(sse(e));
    res.end();
  });
  return { server, seen, setMode: (m) => { mode = m; } };
}

/** What the probed endpoint refuses: the wrong verb for the mode, `model` in the body, no body version. */
function vertexAccepts(req, body) {
  if (req.url !== (body.stream === true ? STREAM_PATH : PATH)) return `unexpected path ${req.url}`;
  if ('model' in body) return 'model: Extra inputs are not permitted';
  if (body.anthropic_version !== 'vertex-2023-10-16') return 'anthropic_version: Field required';
  return null;
}

/** Fake OpenRouter `/api/v1/messages`: the fallback, always a clean streamed answer. */
function fakeOpenRouter({ key, cert }) {
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, headers: req.headers, body });
    if (req.url !== '/api/v1/messages') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse(OR_START));
    for (const d of DELTAS) res.write(sse(d));
    for (const e of OR_END) res.write(sse(e));
    res.end();
  });
  return { server, seen };
}

/** POST as a native client; a header set to undefined is NOT sent. */
function post(port, path, body, headers = {}) {
  const payload = JSON.stringify(body);
  const merged = {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
    'x-api-key': 'ppq-test-key', 'x-query-source': 'api', 'anthropic-version': '2023-06-01', ...headers,
  };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  return new Promise((resolve, reject) => {
    const r = https.request({ host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, agent: false, headers: merged }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        // The routing receipt (#517) is set aside: `body` is the relayed frames, `raw` what was sent.
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, raw, ...splitReceipt(raw) });
      });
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

const REQ = (extra = {}) => ({ model: SLUG, max_tokens: 200, stream: true, messages: [{ role: 'user', content: 'Say OK.' }], ...extra });
const CLAUDE_CODE_BETAS = 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,mid-conversation-tool-changes-2026-07-01,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,effort-2025-11-24,extended-cache-ttl-2025-04-11';

test('Vertex serves Claude on the Messages wire behind Anthropic; OpenRouter stays behind it (horse-power #1758)', { skip: !haveOpenssl() && 'openssl not available', timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'messages-direct-vertex-claude-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=DNS:localhost,DNS:api.anthropic.com,DNS:oauth2.googleapis.com,DNS:${VERTEX_HOST}`,
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  // A throwaway service-account key: the fake token endpoint never verifies it.
  const saKeyPem = execFileSync('openssl', ['genrsa', '2048'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8');
  const saKeyJson = Buffer.from(JSON.stringify({ client_email: 'test@example.iam.gserviceaccount.com', private_key: saKeyPem })).toString('base64');

  const [inboundPort, hpPort, orPort, anPort, vxPort, oauthPort] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const or = fakeOpenRouter(tls);
  const an = fakeMessagesApi(tls, { id: 'msg_an1', accepts: (req) => (req.url === '/v1/messages' ? null : 'unexpected path') });
  const vx = fakeMessagesApi(tls, { id: 'msg_vrtx_1', accepts: vertexAccepts });
  const oauth = fakeOAuth(tls);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(an.server, anPort), listen(vx.server, vxPort), listen(oauth.server, oauthPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      ANTHROPIC_PORT: String(anPort), ANTHROPIC_API_KEY: 'anthropic-test-key',
      VERTEX_PORT: String(vxPort), GOOGLE_OAUTH_PORT: String(oauthPort), VERTEX_SA_KEY_JSON: saKeyJson,
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const settleOf = (id) => waitFor(() => hp.settles.find((s) => s.request_id === id), `the ${id} settle\n${logs}`);

  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    // 0. Anthropic healthy: it serves, and Vertex is never asked.
    const first = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-anthropic' });
    assert.equal(first.status, 200, first.body);
    assert.equal((await settleOf('req-anthropic')).provider, 'anthropic');
    assert.equal(vx.seen.length, 0);

    // 1. Anthropic refuses our account (its 400 for an empty balance): Vertex
    // serves the same request, streamed.
    an.setMode(400);
    const direct = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-vertex', 'anthropic-beta': CLAUDE_CODE_BETAS });
    assert.equal(direct.status, 200, direct.body);
    const expected = [START('msg_vrtx_1', SLUG), ...DELTAS, ...END].map(sse).join('');
    assert.equal(direct.body, expected, 'Vertex’s frames, the model id rewritten to the public slug');
    assert.equal(or.seen.length, 0, 'OpenRouter was never asked');
    const sent = vx.seen.at(-1);
    assert.equal(sent.path, STREAM_PATH, 'the streaming verb');
    assert.equal(sent.headers.host, VERTEX_HOST);
    assert.equal(sent.headers.authorization, 'Bearer minted-token');
    assert.equal(sent.headers['x-api-key'], undefined, 'no API key header');
    assert.equal(sent.headers['anthropic-version'], undefined, 'the version rides in the body');
    assert.equal(sent.headers['anthropic-beta'], CLAUDE_CODE_BETAS, 'the caller’s betas ride in the header');
    assert.equal('model' in sent.body, false, 'the model is named by the path');
    assert.equal(sent.body.anthropic_version, 'vertex-2023-10-16');
    assert.equal(sent.body.stream, true);
    assert.deepEqual(sent.body.messages, REQ().messages);
    const settle = await settleOf('req-vertex');
    assert.equal(settle.endpoint, 'messages');
    assert.equal(settle.provider, 'vertex-claude');
    assert.equal(settle.route, 'direct');
    assert.equal(settle.direct_provider, 'vertex-claude');
    assert.equal(settle.cost_source, 'catalog-tokens');
    assert.equal(settle.model, SLUG);
    assert.equal(settle.upstream_model, MODEL_ID);
    assert.equal(settle.served_model, MODEL_ID);
    assert.equal(settle.input_tokens, 12);
    assert.equal(settle.cache_read_tokens, 4);
    assert.equal(settle.cache_write_tokens, 2);
    assert.equal(settle.cache_write_1h_tokens, 2);
    assert.equal(settle.output_tokens, 3);
    assert.equal(settle.trace?.route?.chosen, 'vertex-claude');
    assert.deepEqual(settle.trace?.route?.failed?.map((f) => [f.provider, f.status]), [['anthropic', 400]]);

    // 2. Not streamed: the other verb, one JSON message back.
    const plain = await post(inboundPort, '/v1/messages', REQ({ stream: false }), { 'x-request-id': 'req-vertex-json' });
    assert.equal(plain.status, 200, plain.body);
    assert.equal(JSON.parse(plain.body).model, SLUG);
    assert.equal(vx.seen.at(-1).path, PATH);
    assert.equal(vx.seen.at(-1).body.stream, false);
    assert.equal('model' in vx.seen.at(-1).body, false);
    assert.equal((await settleOf('req-vertex-json')).provider, 'vertex-claude');

    // 3. /v1/chat/completions: translated to Messages, as for Anthropic.
    const chat = await post(inboundPort, '/v1/chat/completions', {
      model: SLUG, stream: true, max_tokens: 200,
      messages: [{ role: 'system', content: 'Be brief.', cache_control: { type: 'ephemeral' } }, { role: 'user', content: 'Say OK.' }],
    }, { 'x-request-id': 'req-vertex-chat', authorization: 'Bearer ppq-test-key', 'x-api-key': undefined, 'anthropic-version': undefined });
    assert.equal(chat.status, 200, chat.body);
    assert.match(chat.body, /"content":"OK"/, 'chat SSE translated back from Vertex’s Messages frames');
    const chatSent = vx.seen.at(-1);
    assert.equal(chatSent.path, STREAM_PATH);
    assert.equal(chatSent.headers.authorization, 'Bearer minted-token');
    assert.equal(chatSent.headers['x-api-key'], undefined);
    assert.equal(chatSent.headers['anthropic-version'], undefined);
    assert.equal('model' in chatSent.body, false);
    assert.equal(chatSent.body.anthropic_version, 'vertex-2023-10-16');
    assert.match(JSON.stringify(chatSent.body.system), /"cache_control":\{"type":"ephemeral"\}/, 'the caller’s cache mark reached the Messages body');
    const chatSettle = await settleOf('req-vertex-chat');
    assert.equal(chatSettle.provider, 'vertex-claude');
    assert.equal(chatSettle.direct_provider, 'vertex-claude');
    assert.equal(oauth.state.minted, 1, 'one token, reused');

    // 4. A beta the endpoint does not take: not sent there, OpenRouter serves.
    const before = vx.seen.length;
    const odd = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-beta', 'anthropic-beta': 'claude-code-20250219,fast-mode-2026-02-01' });
    assert.equal(odd.status, 200, odd.body);
    assert.equal(vx.seen.length, before, 'Vertex never saw it');
    const oddSettle = await settleOf('req-beta');
    assert.equal(oddSettle.provider, 'openrouter');
    assert.deepEqual(oddSettle.trace?.route?.skipped?.map((s) => [s.provider, s.reason, s.field]), [['vertex-claude', 'unsupported_beta', 'fast-mode-2026-02-01']]);

    // 5. hp's own list on the candidate takes its place.
    hp.state.vertex = { ...VERTEX, anthropic_betas: ['claude-code-20250219', 'fast-mode-2026-02-01'] };
    const listed = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-beta-listed', 'anthropic-beta': 'claude-code-20250219,fast-mode-2026-02-01' });
    assert.equal(listed.status, 200, listed.body);
    assert.equal((await settleOf('req-beta-listed')).provider, 'vertex-claude');
    hp.state.vertex = VERTEX;

    // 6. A path that names another model than the candidate's is not sent.
    hp.state.vertex = { ...VERTEX, path: `${BASE}claude-haiku-5-5:rawPredict` };
    const seenBefore = vx.seen.length;
    const crossed = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-path' });
    assert.equal(crossed.status, 200, crossed.body);
    assert.equal(vx.seen.length, seenBefore);
    const crossedSettle = await settleOf('req-path');
    assert.equal(crossedSettle.provider, 'openrouter');
    assert.deepEqual(crossedSettle.trace?.route?.skipped?.map((s) => [s.provider, s.reason]), [['vertex-claude', 'direct_path_unknown']]);
    hp.state.vertex = VERTEX;

    // 7. A caller's pin on `google-vertex` is this row (Anthropic healthy
    // again); a pin on a region is not, and OpenRouter enforces it.
    an.setMode('serve');
    const pinned = await post(inboundPort, '/v1/messages', REQ({ provider: { only: ['google-vertex'] } }), { 'x-request-id': 'req-pin' });
    assert.equal(pinned.status, 200, pinned.body);
    const pinSettle = await settleOf('req-pin');
    assert.equal(pinSettle.provider, 'vertex-claude');
    assert.equal('provider' in vx.seen.at(-1).body, false, 'the pin is absorbed, never forwarded');
    const regional = await post(inboundPort, '/v1/messages', REQ({ provider: { only: ['google-vertex/us-east5'] } }), { 'x-request-id': 'req-pin-region' });
    assert.equal(regional.status, 200, regional.body);
    assert.equal((await settleOf('req-pin-region')).provider, 'openrouter');
    // The large-account shape: both first parties allowed, Anthropic first.
    const both = await post(inboundPort, '/v1/messages', REQ({ provider: { only: ['anthropic', 'google-vertex'], order: ['anthropic', 'google-vertex'], allow_fallbacks: true } }), { 'x-request-id': 'req-pin-both' });
    assert.equal(both.status, 200, both.body);
    assert.equal((await settleOf('req-pin-both')).provider, 'anthropic');
    // The same shape with Anthropic refusing: the caller's second choice
    // serves, direct. The first had its turn.
    an.setMode(400);
    const BOTH = { only: ['anthropic', 'google-vertex'], order: ['anthropic', 'google-vertex'], allow_fallbacks: true };
    const second = await post(inboundPort, '/v1/messages', REQ({ provider: BOTH }), { 'x-request-id': 'req-pin-both-fallback', 'anthropic-beta': CLAUDE_CODE_BETAS });
    assert.equal(second.status, 200, second.body);
    const secondSettle = await settleOf('req-pin-both-fallback');
    assert.equal(secondSettle.provider, 'vertex-claude');
    assert.deepEqual(secondSettle.trace?.route?.failed?.map((f) => [f.provider, f.status]), [['anthropic', 400]]);
    assert.equal('provider' in vx.seen.at(-1).body, false);
    // An order that puts another provider ahead of Vertex is not this row's.
    const other = await post(inboundPort, '/v1/messages', REQ({ provider: { order: ['amazon-bedrock', 'google-vertex'] } }), { 'x-request-id': 'req-pin-other' });
    assert.equal(other.status, 200, other.body);
    assert.equal((await settleOf('req-pin-other')).provider, 'openrouter');

    // 8. Both refuse: OpenRouter serves, with neither credential.
    an.setMode(529);
    vx.setMode(429);
    const third = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-openrouter' });
    assert.equal(third.status, 200, third.body);
    assert.equal(or.seen.at(-1).headers.authorization, 'Bearer or-test-key');
    assert.equal('anthropic_version' in or.seen.at(-1).body, false);
    const thirdSettle = await settleOf('req-openrouter');
    assert.equal(thirdSettle.provider, 'openrouter');
    assert.deepEqual(thirdSettle.trace?.route?.failed?.map((f) => [f.provider, f.status]), [['anthropic', 529], ['vertex-claude', 429]]);
  } finally {
    child.kill('SIGKILL');
    for (const s of [hp.server, or.server, an.server, vx.server, oauth.server]) s.closeAllConnections?.();
    await Promise.all([hp.server, or.server, an.server, vx.server, oauth.server].map((s) => new Promise((r) => s.close(r))));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the bindings hold vertex-claude to Claude ids on the Vertex host, token and Messages wire', () => {
  assert.equal(checkProviderBinding(VERTEX).allowed, true);
  for (const upstream_model of ['gemini-4-pro', 'anthropic/claude-opus-5-6', 'claude-opus-5-6\n', 'publishers/google/models/gemini-4-pro', undefined]) {
    assert.equal(checkProviderBinding({ ...VERTEX, upstream_model }).reason, 'provider_model_mismatch', String(upstream_model));
  }
  assert.equal(checkProviderBinding({ ...VERTEX, host: 'us-east5-aiplatform.googleapis.com' }).reason, 'provider_host_mismatch');
  assert.equal(checkProviderBinding({ ...VERTEX, key_ref: 'anthropic' }).reason, 'provider_key_mismatch');
  assert.equal(checkProviderBinding({ ...VERTEX, api_style: 'openai' }).reason, 'provider_api_style_mismatch');
  // The Gemini row keeps its own style and cannot take this one.
  assert.equal(checkProviderBinding({ ...VERTEX, provider: 'vertex' }).reason, 'provider_api_style_mismatch');

  // Family: a Claude model reaches the Vertex host as vertex-claude only, and
  // a Google model as vertex only.
  assert.equal(checkBinding(SLUG, VERTEX_HOST, 'vertex-claude').allowed, true);
  assert.equal(checkBinding(SLUG, VERTEX_HOST, 'vertex').allowed, false);
  assert.equal(checkBinding('google/gemini-4-pro', VERTEX_HOST, 'vertex').allowed, true);
  assert.equal(checkBinding('google/gemini-4-pro', VERTEX_HOST, 'vertex-claude').allowed, false);
  assert.equal(checkBinding('openai/gpt-6', VERTEX_HOST, 'vertex-claude').allowed, false);
});

test('an order naming Anthropic first and Vertex second is the Vertex row’s; any other provider ahead of it is not', () => {
  const row = { provider: 'vertex-claude', upstreamModelId: MODEL_ID, orSlug: SLUG, supportsTools: true, supportsImageInput: true, enabled: true, enabledOverride: null };
  const msgs = [{ role: 'user', content: 'hi' }];
  const gate = (provider, r = row) => evaluateDirectEligibility({ payload: { model: SLUG, messages: msgs, provider }, path: '/chat/completions', modelSuffixes: [], row: r }).eligible;
  assert.equal(gate({ order: ['google-vertex'] }), true);
  assert.equal(gate({ order: ['anthropic', 'google-vertex'] }), true);
  assert.equal(gate({ order: ['Anthropic', 'anthropic', 'Google Vertex'] }), true);
  assert.equal(gate({ only: ['anthropic', 'google-vertex'], order: ['anthropic', 'google-vertex'], allow_fallbacks: true }), true);
  assert.equal(gate({ order: ['anthropic'] }), false, 'the row is not named');
  assert.equal(gate({ order: ['amazon-bedrock', 'google-vertex'] }), false);
  assert.equal(gate({ order: ['anthropic', 'amazon-bedrock', 'google-vertex'] }), false);
  assert.equal(gate({ order: ['anthropic', 'google-vertex/us-east5'] }), false, 'a region is not this row');
  assert.equal(gate({ only: ['anthropic'] }), false, 'not an alias for Anthropic');
  assert.equal(gate({ ignore: ['google-vertex'] }), false);
  assert.equal(gate({ ignore: ['anthropic'] }), true);
  assert.equal(gate({ zdr: true }), false);
  assert.equal(gate({ data_collection: 'deny' }), false);
  // Every other row keeps the first-entry rule.
  const an = { ...row, provider: 'anthropic' };
  assert.equal(gate({ order: ['anthropic', 'google-vertex'] }, an), true);
  assert.equal(gate({ order: ['google-vertex', 'anthropic'] }, an), false);
  const rs = { ...row, provider: 'respan', upstreamModelId: `anthropic/${MODEL_ID}` };
  assert.equal(gate({ order: ['google-vertex', 'anthropic'] }, rs), false);
});

test('vertexClaudePath: the candidate’s own model on the global endpoint, the verb by mode', () => {
  assert.equal(vertexClaudePath(VERTEX, true), STREAM_PATH);
  assert.equal(vertexClaudePath(VERTEX, false), PATH);
  const bad = [
    `${BASE}claude-haiku-5-5:rawPredict`, // another model
    `${BASE}${MODEL_ID}:streamRawPredict`, // hp names the non-streaming path
    `${BASE}${MODEL_ID}`,
    `${BASE}${MODEL_ID}:rawPredict?alt=sse`,
    `/v1/projects/test-project-1/locations/us-east5/publishers/anthropic/models/${MODEL_ID}:rawPredict`,
    `/v1/projects/test-project-1/locations/global/publishers/google/models/${MODEL_ID}:rawPredict`,
    `/v1/projects/test-project-1/locations/global/publishers/anthropic/models/../${MODEL_ID}:rawPredict`,
    `/v1beta1/projects/test-project-1/locations/global/publishers/anthropic/models/${MODEL_ID}:rawPredict`,
    '/v1/messages',
    undefined,
    null,
    42,
  ];
  for (const path of bad) assert.equal(vertexClaudePath({ ...VERTEX, path }, true), null, String(path));
  assert.equal(vertexClaudePath({ ...VERTEX, upstream_model: undefined }, true), null);
  assert.equal(vertexClaudePath(undefined, true), null);
  // The Messages dialect reads the same rule.
  assert.equal(MESSAGES_DIALECT.directPathFor(PATH, 'vertex-claude', { stream: false, upstreamModel: MODEL_ID }), PATH);
  assert.equal(MESSAGES_DIALECT.directPathFor(PATH, 'vertex-claude', { stream: true, upstreamModel: MODEL_ID }), STREAM_PATH);
  assert.equal(MESSAGES_DIALECT.directPathFor(PATH, 'vertex-claude', { stream: true, upstreamModel: 'claude-haiku-5-5' }), null);
  assert.equal(MESSAGES_DIALECT.directPathFor('/v1/messages', 'vertex-claude', { stream: true, upstreamModel: MODEL_ID }), null);
  // Anthropic's own row is unchanged.
  assert.equal(MESSAGES_DIALECT.directPathFor('/v1/messages', 'anthropic'), '/v1/messages');
});

test('toVertexClaudeBody: no model, the body version, the caller’s object untouched', () => {
  const body = { model: MODEL_ID, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], stream: true };
  const out = toVertexClaudeBody(body);
  assert.deepEqual(out, { anthropic_version: 'vertex-2023-10-16', max_tokens: 5, messages: body.messages, stream: true });
  assert.equal(body.model, MODEL_ID);
  // A caller cannot name another version: the enclave's value is the only one.
  assert.equal(toVertexClaudeBody({ anthropic_version: 'x' }).anthropic_version, 'x', 'the projection drops the caller’s field before this runs');
});

test('unsupportedVertexBeta: the probed list, or hp’s when it sends a well-formed one', () => {
  assert.equal(unsupportedVertexBeta(undefined, VERTEX), undefined);
  assert.equal(unsupportedVertexBeta('', VERTEX), undefined);
  assert.equal(unsupportedVertexBeta(CLAUDE_CODE_BETAS, VERTEX), undefined);
  assert.equal(unsupportedVertexBeta(` ${VERTEX_CLAUDE_BETAS.join(' , ')} `, VERTEX), undefined);
  assert.equal(unsupportedVertexBeta('claude-code-20250219,skills-2025-10-02', VERTEX), 'skills-2025-10-02');
  assert.equal(unsupportedVertexBeta('Some Text\n', VERTEX), 'malformed');
  assert.equal(unsupportedVertexBeta('x'.repeat(200), VERTEX), 'malformed');
  const listed = { ...VERTEX, anthropic_betas: ['skills-2025-10-02'] };
  assert.equal(unsupportedVertexBeta('skills-2025-10-02', listed), undefined);
  assert.equal(unsupportedVertexBeta('claude-code-20250219', listed), 'claude-code-20250219', 'hp’s list replaces the built-in one');
  for (const anthropic_betas of [[], 'skills-2025-10-02', [42], ['Bad Name'], Array.from({ length: 129 }, (_, i) => `b-${i}`), null]) {
    assert.equal(unsupportedVertexBeta('skills-2025-10-02', { ...VERTEX, anthropic_betas }), 'skills-2025-10-02', JSON.stringify(anthropic_betas)?.slice(0, 40));
  }
});

test('buildAnthropicRequest for vertex-claude: the streaming path, a Bearer, the body version, no model', () => {
  const basePayload = { model: SLUG, stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] };
  const ports = { [VERTEX_HOST]: 9443 };
  const built = buildAnthropicRequest({ candidate: VERTEX, basePayload, ports, keys: { vertex: 'minted-token' } });
  assert.equal(built.skip, undefined, JSON.stringify(built));
  assert.equal(built.provider, 'vertex-claude');
  assert.equal(built.apiStyle, 'anthropic');
  assert.equal(built.opts.path, STREAM_PATH);
  assert.equal(built.opts.servername, VERTEX_HOST);
  assert.equal(built.opts.headers.authorization, 'Bearer minted-token');
  assert.equal(built.opts.headers['x-api-key'], undefined);
  assert.equal(built.opts.headers['anthropic-version'], undefined);
  const body = JSON.parse(built.bodyStr);
  assert.equal('model' in body, false);
  assert.equal(body.anthropic_version, 'vertex-2023-10-16');
  assert.equal(body.stream, true);
  // No token (the mint failed): skipped, like any candidate without a key.
  assert.equal(buildAnthropicRequest({ candidate: VERTEX, basePayload, ports, keys: {} }).skip, 'no_tunnel_or_key');
  assert.equal(buildAnthropicRequest({ candidate: { ...VERTEX, path: '/v1/messages' }, basePayload, ports, keys: { vertex: 't' } }).skip, 'direct_path_unknown');
  // Anthropic's own candidate is built as before.
  const an = buildAnthropicRequest({ candidate: ANTHROPIC, basePayload, ports: { 'api.anthropic.com': 9444 }, keys: { anthropic: 'k' } });
  assert.equal(an.opts.path, '/v1/messages');
  assert.equal(an.opts.headers['x-api-key'], 'k');
  assert.equal(an.opts.headers.authorization, undefined);
  assert.equal(JSON.parse(an.bodyStr).model, MODEL_ID);
  assert.equal('anthropic_version' in JSON.parse(an.bodyStr), false);
});
