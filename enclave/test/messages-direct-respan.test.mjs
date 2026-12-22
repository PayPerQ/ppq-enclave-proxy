// horse-power #1462: Respan's gateway serves Claude models on Anthropic's own
// Messages wire, ahead of Anthropic first-party. Pinned here, end to end (the
// real server against a fake horse-power, Respan, Anthropic and OpenRouter):
// the credential (Respan's key in Anthropic's header shape, never Anthropic's
// own), the wire id that names Anthropic as the upstream, the `disable_log`
// field the enclave adds on both dialects and only for Respan, the settle
// under `respan`, and the walk to Anthropic and then OpenRouter when Respan
// refuses.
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
import { anthropicModelKey, buildAnthropicRequest } from '../src/anthropic.mjs';
import { checkBinding, checkProviderBinding } from '../src/upstreamBinding.mjs';
import { anthropicFirstPartyId } from '../src/messages.mjs';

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


// hp names Anthropic as the upstream in the wire id; Respan echoes the id it was sent.
const UPSTREAM_ID = 'anthropic/claude-opus-5-5';
const ECHOED_ID = UPSTREAM_ID;
const ANTHROPIC_ID = 'claude-opus-5-5';
const SLUG = 'anthropic/claude-opus-5.5';
const RESPAN_HOST = 'gateway.respan.ai';

const ROW = { or_slug: SLUG, supports_tools: true, supports_image_input: true, context_length: 1000000, tier: 'default' };
const RESPAN = { provider: 'respan', api_style: 'anthropic', host: RESPAN_HOST, path: '/v1/messages', key_ref: 'respan', upstream_model: UPSTREAM_ID, ...ROW };
const ANTHROPIC = { provider: 'anthropic', api_style: 'anthropic', host: 'api.anthropic.com', path: '/v1/messages', key_ref: 'anthropic', upstream_model: ANTHROPIC_ID, ...ROW };
const OPENROUTER = { provider: 'openrouter', api_style: 'openai', host: 'openrouter.ai', path: '/api/v1/chat/completions', key_ref: 'openrouter', upstream_model: SLUG };

/** Fake horse-power: Respan, then Anthropic, then OpenRouter. `respan` may be replaced per test. */
function fakeHp({ key, cert }) {
  const settles = [];
  const errors = [];
  const state = { respan: RESPAN };
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, web_search: false, max_tokens_cap: 50,
        provider_directive: null,
        upstreams: [state.respan, ANTHROPIC, OPENROUTER],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { errors.push(body); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles, errors, state };
}

const sse = (ev) => `data: ${JSON.stringify(ev)}\n\n`;
// Anthropic's own convention: the input side (and both cache buckets) on
// message_start, the output count on message_delta; `msg_…` ids.
const AN_START = { type: 'message_start', message: { id: 'msg_an1', type: 'message', role: 'assistant', content: [], model: ECHOED_ID, stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2 } } } };
const AN_END = [
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
];
const AN_JSON = { id: 'msg_an2', type: 'message', role: 'assistant', model: ECHOED_ID, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } };
const OR_START = { type: 'message_start', message: { id: 'gen-1790000000-m1', type: 'message', role: 'assistant', content: [], model: SLUG, provider: 'Anthropic', stop_reason: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 } } };
const OR_END = [
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3, cost: 0.00021 } },
  { type: 'message_stop' },
];
const DELTAS = [
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
  { type: 'content_block_stop', index: 0 },
];

/** Fake Messages API (Respan's gateway or Anthropic): streams, answers one JSON body, or refuses with `mode` as the status. */
function fakeMessagesApi({ key, cert }, echoed) {
  let mode = 'serve';
  const seen = [];
  const withModel = (o) => JSON.parse(JSON.stringify(o).replace(`"model":"${ECHOED_ID}"`, `"model":"${echoed}"`));
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, headers: req.headers, body });
    if (req.url !== '/v1/messages') { res.writeHead(404); return res.end(); }
    if (mode !== 'serve') {
      res.writeHead(mode, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'error', message: 'refused' } }));
    }
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(withModel(AN_JSON)));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse(withModel(AN_START)));
    for (const d of DELTAS) res.write(sse(d));
    for (const e of AN_END) res.write(sse(e));
    res.end();
  });
  return { server, seen, setMode: (m) => { mode = m; } };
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

test('Respan serves Claude on the Messages wire ahead of Anthropic; Anthropic and OpenRouter stay behind it (horse-power #1462)', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'messages-direct-respan-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=DNS:localhost,DNS:api.anthropic.com,DNS:${RESPAN_HOST}`,
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort, anPort, rsPort] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const or = fakeOpenRouter(tls);
  const an = fakeMessagesApi(tls, 'claude-opus-5-5-20260921');
  const rs = fakeMessagesApi(tls, ECHOED_ID);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(an.server, anPort), listen(rs.server, rsPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      ANTHROPIC_PORT: String(anPort), ANTHROPIC_API_KEY: 'anthropic-test-key',
      RESPAN_PORT: String(rsPort), RESPAN_API_KEY: 'respan-test-key',
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    // 1. /v1/messages, served by Respan: the caller's body as is plus the
    // enclave's `disable_log`, Respan's key in Anthropic's header shape, the caller's
    // version and beta headers riding through.
    const direct = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-respan', 'anthropic-beta': 'interleaved-thinking-2025-05-14' });
    assert.equal(direct.status, 200, direct.body);
    const expected = [AN_START, ...DELTAS, ...AN_END].map(sse).join('').replace(`"model":"${ECHOED_ID}"`, `"model":"${SLUG}"`);
    assert.equal(direct.body, expected, 'Respan’s frames, the wire id rewritten to the public slug');
    assert.equal(an.seen.length, 0, 'Anthropic was never asked');
    assert.equal(or.seen.length, 0, 'OpenRouter was never asked');
    const sent = rs.seen.at(-1);
    assert.equal(sent.path, '/v1/messages');
    assert.equal(sent.headers.host, RESPAN_HOST);
    assert.equal(sent.headers['x-api-key'], 'respan-test-key', 'Respan’s key, never Anthropic’s');
    assert.equal(sent.headers.authorization, undefined);
    assert.equal(sent.headers['anthropic-version'], '2023-06-01');
    assert.equal(sent.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14');
    assert.equal(sent.body.model, UPSTREAM_ID, 'the wire id names Anthropic as the upstream');
    assert.equal(sent.body.disable_log, true, 'set by the enclave');
    const settle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan'), `the Respan settle\n${logs}`);
    assert.equal(settle.endpoint, 'messages');
    assert.equal(settle.provider, 'respan');
    assert.equal(settle.route, 'direct');
    assert.equal(settle.direct_provider, 'respan');
    assert.equal(settle.cost_source, 'catalog-tokens');
    assert.equal(settle.total_cost_usd, 0);
    assert.equal(settle.model, SLUG);
    assert.equal(settle.upstream_model, UPSTREAM_ID);
    assert.equal(settle.served_model, ECHOED_ID);
    assert.equal(settle.input_tokens, 12);
    assert.equal(settle.cache_read_tokens, 4);
    assert.equal(settle.cache_write_tokens, 2);
    assert.equal(settle.cache_write_1h_tokens, 2, 'the one-hour share of the write');
    assert.equal(settle.output_tokens, 3);
    assert.equal(settle.trace?.route?.chosen, 'respan');

    // 2. Non-streaming JSON through the same row.
    const plain = await post(inboundPort, '/v1/messages', REQ({ stream: false }), { 'x-request-id': 'req-respan-json' });
    assert.equal(plain.status, 200, plain.body);
    assert.equal(JSON.parse(plain.body).model, SLUG);
    assert.equal(rs.seen.at(-1).body.disable_log, true);
    assert.equal(rs.seen.at(-1).body.stream, false);
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-json'), `the JSON settle\n${logs}`);

    // 3. /v1/chat/completions: translated to Messages for Respan as for
    // Anthropic, with message-level cache_control kept and `disable_log` set.
    const chat = await post(inboundPort, '/v1/chat/completions', {
      model: SLUG, stream: true, max_tokens: 200,
      messages: [{ role: 'system', content: 'Be brief.', cache_control: { type: 'ephemeral' } }, { role: 'user', content: 'Say OK.' }],
    }, { 'x-request-id': 'req-respan-chat', authorization: 'Bearer ppq-test-key', 'x-api-key': undefined, 'anthropic-version': undefined });
    assert.equal(chat.status, 200, chat.body);
    assert.match(chat.body, /"content":"OK"/, 'chat SSE translated back from Respan’s Messages frames');
    const chatSent = rs.seen.at(-1);
    assert.equal(chatSent.path, '/v1/messages');
    assert.equal(chatSent.headers['x-api-key'], 'respan-test-key');
    assert.equal(chatSent.body.model, UPSTREAM_ID);
    assert.equal(chatSent.body.disable_log, true);
    assert.equal(chatSent.body.stream, true);
    assert.match(JSON.stringify(chatSent.body.system), /"cache_control":\{"type":"ephemeral"\}/, 'the caller’s cache mark reached the Messages body');
    const chatSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-chat'), `the chat settle\n${logs}`);
    assert.equal(chatSettle.provider, 'respan');
    assert.equal(chatSettle.direct_provider, 'respan');
    assert.equal(an.seen.length, 0);

    // Anthropic `safeguards` with the beta that enables it (Claude Code in
    // auto mode): served by Respan, the field forwarded as is beside
    // `disable_log`; without the beta it is dropped and still served.
    const SG = [{ type: 'dangerous_tool_use', classifier_context: { v: 1, permission_mode: 'auto' } }];
    const SG_BETA = 'claude-code-20250219,dangerous-tool-use-2026-09-03';
    const guarded = await post(inboundPort, '/v1/messages', REQ({ stream: false, safeguards: SG }), { 'x-request-id': 'req-respan-sg', 'anthropic-beta': SG_BETA });
    assert.equal(guarded.status, 200, guarded.body);
    assert.deepEqual(rs.seen.at(-1).body.safeguards, SG, 'forwarded verbatim');
    assert.equal(rs.seen.at(-1).body.disable_log, true);
    assert.equal(rs.seen.at(-1).headers['anthropic-beta'], SG_BETA);
    const sgSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-sg'), `the safeguards settle\n${logs}`);
    assert.equal(sgSettle.provider, 'respan');
    assert.equal(sgSettle.route_bail_reason, 'none');
    const unguarded = await post(inboundPort, '/v1/messages', REQ({ stream: false, safeguards: SG }), { 'x-request-id': 'req-respan-sg-nobeta' });
    assert.equal(unguarded.status, 200, unguarded.body);
    assert.equal('safeguards' in rs.seen.at(-1).body, false);
    assert.equal((await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-sg-nobeta'), `the no-beta settle\n${logs}`)).provider, 'respan');
    assert.equal(an.seen.length, 0);

    // A per-turn `output_config` and a `tool_addition` block (Claude Code's
    // mid-conversation system message) with their betas: served by Respan,
    // the message sent as it came. Without the betas no Anthropic-wire
    // candidate is tried, and OpenRouter serves as before.
    const TURN = { role: 'system', content: [{ type: 'text', text: 'A tool was added.' }, { type: 'tool_addition', tool: { type: 'tool_reference', name: 'get_weather' } }], output_config: { effort: 'medium' } };
    const TURN_BETA = 'claude-code-20250219,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01';
    const turnReq = REQ({ stream: false, messages: [{ role: 'user', content: [{ type: 'text', text: 'Say OK.' }] }, TURN] });
    const turned = await post(inboundPort, '/v1/messages', turnReq, { 'x-request-id': 'req-respan-turn', 'anthropic-beta': TURN_BETA });
    assert.equal(turned.status, 200, turned.body);
    assert.deepEqual(rs.seen.at(-1).body.messages[1], TURN, 'sent as it came');
    assert.equal(rs.seen.at(-1).headers['anthropic-beta'], TURN_BETA);
    assert.equal((await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-turn'), `the per-turn settle\n${logs}`)).provider, 'respan');
    const seenBefore = [rs.seen.length, an.seen.length, or.seen.length];
    const unturned = await post(inboundPort, '/v1/messages', turnReq, { 'x-request-id': 'req-respan-turn-nobeta' });
    assert.equal(unturned.status, 200, unturned.body);
    const noBetaSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-turn-nobeta'), `the no-beta per-turn settle\n${logs}`);
    assert.equal(noBetaSettle.provider, 'openrouter');
    assert.deepEqual(noBetaSettle.trace?.route?.skipped?.map((s) => [s.provider, s.reason]), [['respan', 'unsupported_message_field'], ['anthropic', 'unsupported_message_field']]);
    assert.deepEqual([rs.seen.length, an.seen.length, or.seen.length], [seenBefore[0], seenBefore[1], seenBefore[2] + 1]);

    // Sampling knobs the model no longer takes are dropped before the request
    // leaves, on both dialects, so it is served here instead of being answered
    // 400 by both direct candidates.
    const knobbed = await post(inboundPort, '/v1/messages', REQ({ stream: false, temperature: 0.7, top_p: 0.9, top_k: 40 }), { 'x-request-id': 'req-respan-knobs' });
    assert.equal(knobbed.status, 200, knobbed.body);
    for (const k of ['temperature', 'top_p', 'top_k']) assert.equal(k in rs.seen.at(-1).body, false, k);
    assert.equal(rs.seen.at(-1).body.disable_log, true);
    const knobSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-knobs'), `the knobs settle\n${logs}`);
    assert.equal(knobSettle.provider, 'respan');
    // The client's field names ride the trace on this route too.
    assert.ok(knobSettle.trace?.request_shape?.fields?.includes('temperature'), JSON.stringify(knobSettle.trace?.request_shape));
    const knobbedChat = await post(inboundPort, '/v1/chat/completions', {
      model: SLUG, stream: true, max_tokens: 200, temperature: 0.2, top_p: 0.5, messages: [{ role: 'user', content: 'Say OK.' }],
    }, { 'x-request-id': 'req-respan-knobs-chat', authorization: 'Bearer ppq-test-key', 'x-api-key': undefined, 'anthropic-version': undefined });
    assert.equal(knobbedChat.status, 200, knobbedChat.body);
    for (const k of ['temperature', 'top_p', 'top_k']) assert.equal(k in rs.seen.at(-1).body, false, `chat ${k}`);
    assert.equal((await waitFor(() => hp.settles.find((s) => s.request_id === 'req-respan-knobs-chat'), `the chat knobs settle\n${logs}`)).provider, 'respan');
    assert.equal(an.seen.length, 0);

    // 4. Respan refuses (403, its answer to a bad key): Anthropic serves the
    // same request with its own key and without Respan's field.
    rs.setMode(403);
    const second = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-anthropic' });
    assert.equal(second.status, 200, second.body);
    assert.equal(an.seen.length, 1);
    assert.equal(an.seen[0].headers['x-api-key'], 'anthropic-test-key');
    assert.equal(an.seen[0].body.model, ANTHROPIC_ID);
    assert.equal('disable_log' in an.seen[0].body, false, 'Respan’s field never reaches Anthropic');
    const secondSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-anthropic'), `the Anthropic settle\n${logs}`);
    assert.equal(secondSettle.provider, 'anthropic');
    assert.deepEqual(secondSettle.trace?.route?.failed?.map((f) => [f.provider, f.status]), [['respan', 403]]);

    // 5. Both refuse: OpenRouter serves, with neither direct key.
    an.setMode(529);
    const third = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-openrouter' });
    assert.equal(third.status, 200, third.body);
    assert.equal(or.seen.length, 2);
    assert.equal(or.seen.at(-1).headers.authorization, 'Bearer or-test-key');
    assert.equal(or.seen.at(-1).headers['x-api-key'], undefined);
    assert.equal('disable_log' in or.seen.at(-1).body, false);
    const thirdSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-openrouter'), `the OpenRouter settle\n${logs}`);
    assert.equal(thirdSettle.provider, 'openrouter');
    assert.deepEqual(thirdSettle.trace?.route?.failed?.map((f) => [f.provider, f.status]), [['respan', 403], ['anthropic', 529]]);
    rs.setMode('serve');
    an.setMode('serve');

    // 6. A wire id that does not name Anthropic is refused by the provider
    // binding before any request is built: a bare id lets the gateway choose
    // the upstream. Anthropic serves instead.
    hp.state.respan = { ...RESPAN, upstream_model: 'claude-opus-5-5' };
    const before = rs.seen.length;
    const bare = await post(inboundPort, '/v1/messages', REQ(), { 'x-request-id': 'req-bare' });
    assert.equal(bare.status, 200, bare.body);
    assert.equal(rs.seen.length, before, 'Respan never saw the bare id');
    const bareSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-bare'), `the bare-id settle\n${logs}`);
    assert.equal(bareSettle.provider, 'anthropic');
    assert.deepEqual(bareSettle.trace?.route?.skipped?.map((s) => [s.provider, s.reason]), [['respan', 'provider_model_mismatch']]);
  } finally {
    child.kill('SIGKILL');
    await Promise.all([hp.server, or.server, an.server, rs.server].map((s) => new Promise((r) => s.close(r))));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the bindings hold Respan to Claude ids that name Anthropic, on its own host and key', () => {
  assert.equal(checkProviderBinding(RESPAN).allowed, true);
  for (const upstream_model of ['claude-opus-5-5', 'bedrock/us.anthropic.claude-opus-5-5', 'openrouter/claude-opus-5.5', 'anthropic/gpt-6', 'anthropic/claude-opus-5-5\n', undefined]) {
    assert.equal(checkProviderBinding({ ...RESPAN, upstream_model }).reason, 'provider_model_mismatch', String(upstream_model));
  }
  assert.equal(checkProviderBinding({ ...RESPAN, host: 'api.anthropic.com' }).reason, 'provider_host_mismatch');
  assert.equal(checkProviderBinding({ ...RESPAN, key_ref: 'anthropic' }).reason, 'provider_key_mismatch');
  assert.equal(checkProviderBinding({ ...RESPAN, api_style: 'openai' }).reason, 'provider_api_style_mismatch');
  assert.equal(checkProviderBinding({ ...ANTHROPIC, host: RESPAN_HOST }).reason, 'provider_host_mismatch', 'the Anthropic key is never offered to Respan');
  // The family: Claude may reach the gateway, as `respan` only; no other family may.
  assert.equal(checkBinding(SLUG, RESPAN_HOST, 'respan').allowed, true);
  assert.equal(checkBinding(SLUG, RESPAN_HOST, 'anthropic').allowed, false);
  assert.equal(checkBinding('openai/gpt-6', RESPAN_HOST, 'respan').allowed, false);
  assert.equal(checkBinding('google/gemini-4-neon', RESPAN_HOST, 'respan').allowed, false);
});

test('per-model rules keyed by Anthropic ids hold under Respan’s prefixed wire id', () => {
  assert.equal(anthropicModelKey('anthropic/claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(anthropicModelKey('claude-opus-5-5'), 'claude-opus-5-5');
  const built = buildAnthropicRequest({
    candidate: RESPAN,
    basePayload: { model: SLUG, stream: true, max_tokens: 8000, reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] },
    ports: { [RESPAN_HOST]: 9463 },
    keys: { respan: 'respan-test-key', anthropic: 'anthropic-test-key' },
  });
  assert.equal(built.skip, undefined);
  const body = JSON.parse(built.bodyStr);
  assert.equal(body.model, UPSTREAM_ID);
  assert.deepEqual(
    body.thinking,
    { type: 'adaptive', display: 'summarized' },
    'an adaptive-only model, whatever prefix the wire id carries (its summary asked for)',
  );
  assert.equal(body.disable_log, true);
  assert.equal(built.opts.servername, RESPAN_HOST);
  assert.equal(built.opts.headers['x-api-key'], 'respan-test-key');
  // Token counting goes to Anthropic itself, so it takes Anthropic's id, not Respan's.
  assert.equal(anthropicFirstPartyId(SLUG, [RESPAN, ANTHROPIC, OPENROUTER]), ANTHROPIC_ID);
  assert.equal(anthropicFirstPartyId(SLUG, [RESPAN, OPENROUTER]), ANTHROPIC_ID, 'derived from the slug when Anthropic offers no candidate');
});
