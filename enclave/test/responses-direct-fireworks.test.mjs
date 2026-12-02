// horse-power #1457: on the in-enclave /v1/responses route a Fireworks
// candidate hp offers is tried FIRST, as an allowlisted pass-through to
// Fireworks' own /inference/v1/responses; OpenRouter stays the fallback.
// Driven end to end like responses-direct-openai.test.mjs: the real server
// against a fake horse-power, a fake Fireworks and a fake OpenRouter.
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
import { splitReceipt } from './receiptLines.mjs';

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

const UPSTREAM_ID = 'accounts/fireworks/models/deepseek-v4p1-flash-1017';
const SLUG = 'deepseek/deepseek-v4.1-flash-1017';
const SAFETY_SECRET = 'safety-test-secret';
const ULTRAFAST = 'deepseek-v4.1-flash-1017-ultrafast';
const ULTRAFAST_ROUTER = 'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast';

/** Fake horse-power: a Fireworks candidate (hp's chat path) ahead of OpenRouter. */
function fakeHp({ key, cert }) {
  const settles = [];
  const errors = [];
  let tier = 'default';
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, web_search: false, max_tokens_cap: 50,
        // hp #1220: a direct-only tier is offered as its one Fireworks router.
        ...(body.model === ULTRAFAST ? { direct_only: { provider: 'fireworks' } } : {}),
        upstreams: body.model === ULTRAFAST ? [
          { provider: 'fireworks', api_style: 'openai', host: 'api.fireworks.ai', path: '/inference/v1/chat/completions', key_ref: 'fireworks',
            upstream_model: ULTRAFAST_ROUTER, or_slug: ULTRAFAST, supports_tools: true, supports_image_input: false },
        ] : [
          { provider: 'fireworks', api_style: 'openai', host: 'api.fireworks.ai', path: '/inference/v1/chat/completions', key_ref: 'fireworks',
            upstream_model: UPSTREAM_ID, or_slug: SLUG, supports_tools: true, supports_image_input: true, context_length: 256000, tier,
            ...(tier === 'default' ? {} : { service_tier: tier }) },
          { provider: 'openrouter', api_style: 'openai', host: 'openrouter.ai', path: '/api/v1/chat/completions', key_ref: 'openrouter', upstream_model: SLUG },
        ],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { errors.push(body); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles, errors, setTier: (v) => { tier = v; } };
}

const sse = (ev) => `data: ${JSON.stringify(ev)}\n\n`;
// Fireworks' wire (probed 2026-12-02): data-only frames, the full account
// path as the model echo, usage on the terminal event, cached a subset.
const FW_USAGE = { input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
const FW_CREATED = { type: 'response.created', sequence_number: 0, response: { id: 'resp_fw1', object: 'response', model: UPSTREAM_ID, status: 'in_progress', usage: null } };
const DELTAS = [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } },
  { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
];
const FW_END = [
  { type: 'response.completed', response: { id: 'resp_fw1', object: 'response', model: UPSTREAM_ID, status: 'completed', usage: FW_USAGE } },
];
const OR_CREATED = { type: 'response.created', sequence_number: 0, response: { id: 'gen-1790000000-r1', object: 'response', model: SLUG, status: 'in_progress', usage: null } };
const OR_END = [
  { type: 'response.completed', response: { id: 'gen-1790000000-r1', object: 'response', model: SLUG, status: 'completed', usage: { ...FW_USAGE, cost: 0.00021 } } },
];

/** Fake Fireworks: `/inference/v1/responses` answers; any other path is a 404, as on api.fireworks.ai. */
function fakeFireworks({ key, cert }) {
  let mode = 'stream';
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, headers: req.headers, body });
    if (req.url !== '/inference/v1/responses') { res.writeHead(404); return res.end(); }
    if (mode === 'status500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'internal', type: 'error' } }));
    }
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...FW_END[0].response, output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }] }));
    }
    // The echo is whatever was addressed (a router path for a router).
    const echo = (ev) => sse(ev).replaceAll(UPSTREAM_ID, body.model);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(echo(FW_CREATED));
    for (const d of DELTAS) res.write(sse(d));
    for (const e of FW_END) res.write(echo(e));
    res.end();
  });
  return { server, seen, setMode: (m) => { mode = m; } };
}

/** Fake OpenRouter `/api/v1/responses`: the fallback. */
function fakeOpenRouter({ key, cert }) {
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, headers: req.headers, body });
    if (req.url !== '/api/v1/responses') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse(OR_CREATED));
    for (const d of DELTAS) res.write(sse(d));
    for (const e of OR_END) res.write(sse(e));
    res.end();
  });
  return { server, seen };
}

function post(port, path, body, headers = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        'x-api-key': 'ppq-test-key', 'x-query-source': 'api', ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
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

const TOOL = { type: 'function', name: 'get_weather', description: 'd', parameters: { type: 'object', properties: {} } };
const REQ = (extra = {}) => ({ model: SLUG, max_output_tokens: 200, stream: true, instructions: 'Be terse.', input: 'Say OK.', reasoning: { effort: 'low' }, ...extra });

test('/v1/responses: a Fireworks candidate serves the dialect direct as a pass-through, OpenRouter stays the fallback (horse-power #1457)', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'responses-direct-fw-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:api.fireworks.ai',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort, fwPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const or = fakeOpenRouter(tls);
  const fw = fakeFireworks(tls);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(fw.server, fwPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      FIREWORKS_PORT: String(fwPort), FIREWORKS_API_KEY: 'fireworks-test-key',
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      SAFETY_IDENTIFIER_SECRET: SAFETY_SECRET,
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    // 1. Served direct, on the Responses surface beside the candidate's chat path.
    const direct = await post(inboundPort, '/v1/responses', REQ({ user: 'caller-chosen', temperature: 0.2, top_p: 0.9, tools: [TOOL], max_output_tokens: 5 }), { 'x-request-id': 'req-direct' });
    assert.equal(direct.status, 200, direct.body);
    assert.match(direct.headers['content-type'], /text\/event-stream/);
    const expected = [FW_CREATED, ...DELTAS, ...FW_END].map(sse).join('').replaceAll(`"model":"${UPSTREAM_ID}"`, `"model":"${SLUG}"`);
    assert.equal(direct.body, expected, 'Fireworks’ frames, the account path rewritten to the public slug');
    assert.equal(or.seen.length, 0, 'OpenRouter was never asked');
    assert.equal(fw.seen.length, 1);
    const sent = fw.seen[0];
    assert.equal(sent.path, '/inference/v1/responses');
    assert.equal(sent.headers.authorization, 'Bearer fireworks-test-key');
    assert.match(sent.headers['x-session-affinity'], /^[0-9a-f]{32}$/, 'prompt-cache affinity, keyed on the conversation head');
    assert.equal(sent.body.model, UPSTREAM_ID);
    assert.equal(sent.body.store, false);
    assert.equal(sent.body.stream, true);
    assert.equal(sent.body.max_output_tokens, 5, 'no minimum on this wire');
    assert.equal(sent.body.instructions, 'Be terse.');
    assert.equal(sent.body.input, 'Say OK.');
    assert.deepEqual(sent.body.reasoning, { effort: 'low' });
    assert.deepEqual(sent.body.tools, [TOOL]);
    assert.equal(sent.body.temperature, 0.2, 'sampling fields ride to an open-weight speaker');
    assert.equal(sent.body.top_p, 0.9);
    assert.equal('user' in sent.body, false);
    assert.equal('safety_identifier' in sent.body, false, 'an OpenAI parameter');
    const settle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-direct'), `the direct settle\n${logs}`);
    assert.equal(settle.endpoint, 'responses');
    assert.equal(settle.provider, 'fireworks');
    assert.equal(settle.route, 'direct');
    assert.equal(settle.route_bail_reason, 'none');
    assert.equal(settle.direct_provider, 'fireworks');
    assert.equal(settle.cost_source, 'catalog-tokens');
    assert.equal(settle.model, SLUG);
    assert.equal(settle.upstream_model, UPSTREAM_ID);
    assert.equal(settle.served_model, UPSTREAM_ID);
    assert.equal(settle.input_tokens, 12);
    assert.equal(settle.cache_read_tokens, 4);
    assert.equal(settle.output_tokens, 3);
    assert.equal(settle.reasoning_tokens, 1);
    assert.equal(settle.trace?.route?.chosen, 'fireworks');
    assert.equal(hp.errors.some((e) => e.trace?.client_request_id === 'req-direct'), false);

    // The same conversation head keeps its affinity; another head does not share it.
    await post(inboundPort, '/v1/responses', REQ({ input: [{ role: 'user', content: 'Say OK.' }, { role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }, { role: 'user', content: 'again' }] }), { 'x-request-id': 'req-turn2' });
    await post(inboundPort, '/v1/responses', REQ({ instructions: 'Be verbose.' }), { 'x-request-id': 'req-other' });
    assert.equal(fw.seen.length, 3);
    assert.equal(fw.seen[1].headers['x-session-affinity'], sent.headers['x-session-affinity']);
    assert.notEqual(fw.seen[2].headers['x-session-affinity'], sent.headers['x-session-affinity']);

    // 2. Non-streaming rides it too.
    const json = await post(inboundPort, '/v1/responses', REQ({ stream: false }), { 'x-request-id': 'req-json' });
    assert.equal(json.status, 200, json.body);
    assert.equal(JSON.parse(json.body).model, SLUG);
    assert.equal(fw.seen.at(-1).body.stream, false);
    const jsonSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-json'), `the json settle\n${logs}`);
    assert.equal(jsonSettle.provider, 'fireworks');
    assert.equal(jsonSettle.cache_read_tokens, 4);

    // 3. Fireworks refuses: OpenRouter serves, and the settle says why.
    fw.setMode('status500');
    const fellBack = await post(inboundPort, '/v1/responses', REQ(), { 'x-request-id': 'req-fallback' });
    assert.equal(fellBack.status, 200, fellBack.body);
    assert.equal(fellBack.body, [OR_CREATED, ...DELTAS, ...OR_END].map(sse).join(''));
    const fallbackSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-fallback'), `the fallback settle\n${logs}`);
    assert.equal(fallbackSettle.provider, 'openrouter');
    assert.equal(fallbackSettle.route_bail_reason, 'attempt_failed');
    assert.deepEqual(fallbackSettle.trace?.route?.failed?.map((f) => [f.provider, f.status]), [['fireworks', 500]]);
    fw.setMode('stream');

    // 4. What Fireworks accepts without acting on never reaches it.
    const seenBefore = fw.seen.length;
    const refused = [
      ['req-custom', { tools: [{ type: 'custom', name: 'apply_patch', description: 'd' }] }, 'unmappable_field', 'tools.custom'],
      ['req-namespace', { tools: [{ type: 'namespace', name: 'ns', description: 'd', tools: [TOOL] }] }, 'unmappable_field', 'tools.namespace'],
      ['req-verbosity', { text: { verbosity: 'low' } }, 'unmappable_field', 'text.verbosity'],
      ['req-image', { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,QUJD' }] }] }, 'non_text_content', undefined],
      ['req-stateful', { previous_response_id: 'resp_prev' }, 'unsupported_field', 'previous_response_id'],
      ['req-search', { tools: [{ type: 'web_search' }] }, 'web_search_requires_openrouter', undefined],
    ];
    for (const [id, extra, reason, field] of refused) {
      const res = await post(inboundPort, '/v1/responses', REQ(extra), { 'x-request-id': id });
      assert.equal(res.status, 200, res.body);
      const s = await waitFor(() => hp.settles.find((x) => x.request_id === id), `the ${id} settle\n${logs}`);
      assert.equal(s.provider, 'openrouter', id);
      assert.equal(s.route_bail_reason, reason, id);
      if (field) assert.equal(s.route_bail_field, field, id);
    }
    assert.equal(fw.seen.length, seenBefore, 'Fireworks saw none of them');

    // 5. A tiered row stays on its chat route: the tier is unprobed on this wire.
    hp.setTier('priority');
    await post(inboundPort, '/v1/responses', REQ(), { 'x-request-id': 'req-tier' });
    const tierSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-tier'), `the tier settle\n${logs}`);
    assert.equal(tierSettle.provider, 'openrouter');
    assert.equal(tierSettle.route_bail_field, 'service_tier');
    assert.equal(fw.seen.length, seenBefore);
    hp.setTier('default');

    // 6. A direct-only Fireworks router (hp #1220) is served here, and a
    // failure is refused rather than relayed to OpenRouter.
    const orBefore = or.seen.length;
    const twin = await post(inboundPort, '/v1/responses', REQ({ model: ULTRAFAST }), { 'x-request-id': 'req-twin' });
    assert.equal(twin.status, 200, twin.body);
    assert.equal(fw.seen.at(-1).body.model, ULTRAFAST_ROUTER);
    assert.equal(twin.body.includes(ULTRAFAST_ROUTER), false, 'the router path is hidden from the client');
    assert.ok(twin.body.includes(`"model":"${ULTRAFAST}"`));
    const twinSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-twin'), `the twin settle\n${logs}`);
    assert.equal(twinSettle.provider, 'fireworks');
    assert.equal(twinSettle.served_model, ULTRAFAST_ROUTER);
    fw.setMode('status500');
    const twinDown = await post(inboundPort, '/v1/responses', REQ({ model: ULTRAFAST }), { 'x-request-id': 'req-twin-down' });
    assert.equal(twinDown.status, 503, twinDown.body);
    assert.equal(JSON.parse(twinDown.body).error.code, 'direct_only_model_unavailable');
    assert.equal(or.seen.length, orBefore, 'a direct-only model never reaches OpenRouter');
  } finally {
    child.kill('SIGKILL');
    for (const s of [hp.server, or.server, fw.server]) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
