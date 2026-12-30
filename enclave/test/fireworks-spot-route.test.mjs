// Fireworks Spot end to end (fireworksSpot.mjs): hp lists a `fireworks-spot`
// candidate ahead of the Standard `fireworks` one. Spot serves when it has
// capacity; a 429 or 503, or no first token before hp's deadline, hands the
// request to Standard on the same host with the same session affinity; and
// the client never sees either wire id.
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

const STANDARD_ID = 'accounts/fireworks/models/deepseek-v4p1-flash';
const SPOT_ID = 'accounts/fireworks/routers/deepseek-v4p1-flash-spot';
const SLUG = 'deepseek/deepseek-v4.1-flash';
const FW = { api_style: 'openai', host: 'api.fireworks.ai', path: '/inference/v1/chat/completions', key_ref: 'fireworks', or_slug: SLUG, supports_tools: true, supports_image_input: false, context_length: 163840, tier: 'default', zdr: true };

/** Fake horse-power: Spot, then Standard, then OpenRouter. The Spot candidate and its deadline are settable. */
function fakeHp({ key, cert }) {
  const settles = [];
  const errors = [];
  let deadline = null;
  let spotModel = SPOT_ID;
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, web_search: false, max_tokens_cap: 50, provider_directive: null,
        upstreams: [
          { ...FW, provider: 'fireworks-spot', upstream_model: spotModel, ...(deadline ? { first_token_deadline: deadline } : {}) },
          { ...FW, provider: 'fireworks', upstream_model: STANDARD_ID, supports_image_input: true },
          { provider: 'openrouter', api_style: 'openai', host: 'openrouter.ai', path: '/api/v1/chat/completions', key_ref: 'openrouter', upstream_model: SLUG },
        ],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { errors.push(body); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles, errors, setDeadline: (v) => { deadline = v; }, setSpotModel: (v) => { spotModel = v; } };
}

const sse = (ev) => `data: ${JSON.stringify(ev)}\n\n`;
// What Fireworks sends (probed 2026-12-15): a Spot answer names the STANDARD
// model id in `model`, streaming and not, on the chat wire.
const chatFrames = () => [
  { id: 'chatcmpl-1', object: 'chat.completion.chunk', model: STANDARD_ID, choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }] },
  { id: 'chatcmpl-1', object: 'chat.completion.chunk', model: STANDARD_ID, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } } },
];
const chatJson = () => ({ id: 'chatcmpl-1', object: 'chat.completion', model: STANDARD_ID, choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } } });
// The Messages wire: a non-streaming Spot answer names the ROUTER id.
const messagesJson = (model) => ({ id: 'msg_fw1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 } });

/**
 * Fake api.fireworks.ai, serving Spot and Standard on the one host as the real
 * one does; the request's `model` says which was asked. `spot` is what the
 * Spot router does next: 'ok', a status (429 / 503 / 403), 'hang' (accept and
 * never answer: a request waiting in the queue), or 'cut' (start, then die).
 */
function fakeFireworks({ key, cert }) {
  let spot = 'ok';
  const seen = [];
  const hung = new Set();
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    const isSpot = body.model === SPOT_ID;
    seen.push({ path: req.url, headers: req.headers, body, isSpot });
    const messages = req.url === '/inference/v1/messages';
    if (!messages && req.url !== '/inference/v1/chat/completions') { res.writeHead(404); return res.end(); }
    if (isSpot && typeof spot === 'number') {
      res.writeHead(spot, { 'content-type': 'application/json', ...(spot === 429 ? { 'retry-after': '60' } : {}) });
      return res.end(JSON.stringify({ error: { message: 'spot capacity unavailable', type: 'error', code: spot } }));
    }
    if (isSpot && spot === 'hang') { hung.add(res); res.on('close', () => hung.delete(res)); return; }
    if (messages && body.stream === true) {
      // Fireworks' own Messages stream: counts on message_delta, then message_stop.
      const model = isSpot ? SPOT_ID : STANDARD_ID;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const ev of [
        { type: 'message_start', message: { ...messagesJson(model), content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: messagesJson(model).usage },
        { type: 'message_stop' },
      ]) res.write(sse(ev));
      return res.end();
    }
    if (messages) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(messagesJson(isSpot ? SPOT_ID : STANDARD_ID)));
    }
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(chatJson()));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frames = chatFrames();
    res.write(sse(frames[0]));
    if (isSpot && spot === 'cut') { setTimeout(() => res.destroy(), 150); return; }
    res.write(sse(frames[1]));
    res.end('data: [DONE]\n\n');
  });
  return { server, seen, setSpot: (m) => { spot = m; }, reset: () => { seen.length = 0; }, hungCount: () => hung.size };
}

function fakeOpenRouter({ key, cert }) {
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    seen.push({ path: req.url, body: await readJson(req) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ id: 'gen-1', model: SLUG, provider: 'Fireworks', choices: [{ index: 0, delta: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, cost: 0.0001 } }));
    res.end('data: [DONE]\n\n');
  });
  return { server, seen };
}

function post(port, path, body, headers = {}) {
  const payload = JSON.stringify(body);
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-api-key': 'ppq-test-key', 'x-query-source': 'api', 'anthropic-version': '2023-06-01', ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, raw, ms: Date.now() - t0, ...splitReceipt(raw) });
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

const CHAT = (extra = {}) => ({ model: SLUG, stream: true, max_tokens: 20, messages: [{ role: 'user', content: 'Reply with exactly: pong' }], ...extra });

test('Fireworks Spot: served when it has capacity, Standard behind it for a refusal or a missed deadline', { skip: !haveOpenssl() && 'openssl not available' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fireworks-spot-'));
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
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const settleOf = (id) => waitFor(() => hp.settles.find((s) => s.request_id === id), `the settle for ${id}\n${logs}`);
  const scenario = (opts) => { fw.reset(); fw.setSpot(opts.spot ?? 'ok'); hp.setDeadline(opts.deadline ?? null); hp.setSpotModel(opts.spotModel ?? SPOT_ID); };

  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    await t.test('Spot has capacity: one request, to the Spot router, and the client sees neither wire id', async () => {
      scenario({ spot: 'ok' });
      const res = await post(inboundPort, '/v1/chat/completions', CHAT(), { 'x-request-id': 'req-spot-ok' });
      assert.equal(res.status, 200, res.raw);
      assert.equal(fw.seen.length, 1, 'Standard was never asked');
      const sent = fw.seen[0];
      assert.equal(sent.path, '/inference/v1/chat/completions');
      assert.equal(sent.body.model, SPOT_ID, 'Spot is addressed by its router id');
      assert.equal('service_tier' in sent.body, false, 'never by the body field');
      assert.equal(sent.headers.authorization, 'Bearer fireworks-test-key');
      assert.ok(sent.headers['x-session-affinity'], 'the Fireworks cache hint rides on Spot too');
      // `body` is the relayed frames; the routing receipt beside them is the
      // enclave's own record and names the upstream on purpose.
      assert.equal(res.body.includes('accounts/fireworks'), false, 'no wire id in the answer');
      assert.ok(res.body.includes(`"model":"${SLUG}"`), 'the public slug stands in for it');
      const settle = await settleOf('req-spot-ok');
      assert.equal(settle.provider, 'fireworks-spot', 'hp prices this against the Spot row');
      assert.equal(settle.upstream_model, SPOT_ID);
      assert.equal(settle.served_model, STANDARD_ID, 'the echo hp matches the row against');
      assert.equal(settle.input_tokens, 12);
      assert.equal(settle.output_tokens, 3);
      assert.deepEqual(settle.trace?.route?.failed ?? [], []);
      assert.equal(or.seen.length, 0);
    });

    await t.test('non-streaming: the Standard-id echo of a Spot answer is rewritten too', async () => {
      scenario({ spot: 'ok' });
      const res = await post(inboundPort, '/v1/chat/completions', CHAT({ stream: false }), { 'x-request-id': 'req-spot-json' });
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.raw.includes('accounts/fireworks'), false);
      assert.equal(JSON.parse(res.raw).model, SLUG);
      assert.equal((await settleOf('req-spot-json')).provider, 'fireworks-spot');
    });

    for (const status of [429, 503]) {
      await t.test(`Spot answers ${status}: Standard serves, with the same session affinity, and the trace names the refusal`, async () => {
        scenario({ spot: status });
        const id = `req-spot-${status}`;
        const res = await post(inboundPort, '/v1/chat/completions', CHAT(), { 'x-request-id': id });
        assert.equal(res.status, 200, res.raw);
        assert.deepEqual(fw.seen.map((s) => s.body.model), [SPOT_ID, STANDARD_ID], 'Spot first, then Standard');
        assert.equal(fw.seen[0].headers['x-session-affinity'], fw.seen[1].headers['x-session-affinity'], 'one affinity key: the fallback keeps the prompt cache');
        assert.equal('service_tier' in fw.seen[1].body, false);
        assert.equal(res.body.includes('accounts/fireworks'), false);
        const settle = await settleOf(id);
        assert.equal(settle.provider, 'fireworks', 'priced against the Standard row');
        assert.equal(settle.upstream_model, STANDARD_ID);
        assert.deepEqual(settle.trace.route.failed, [
          // The stub's 429 carries `retry-after: 60`; the trace keeps the wait.
          // A 503's envelope is read as a 4xx's is: its type, and that its message matched no wording.
          status === 429
            ? { provider: 'fireworks-spot', status, class: 'http_4xx', retry_after: 60 }
            : { provider: 'fireworks-spot', status, class: 'http_5xx', type: 'error', category: 'unrecognised' },
        ]);
        assert.equal(or.seen.length, 0, 'OpenRouter was not needed');
      });
    }

    await t.test('a status Fireworks did not state (403) still falls to Standard, and is traced as what it was', async () => {
      scenario({ spot: 403 });
      const res = await post(inboundPort, '/v1/chat/completions', CHAT(), { 'x-request-id': 'req-spot-403' });
      assert.equal(res.status, 200, res.raw);
      const settle = await settleOf('req-spot-403');
      assert.equal(settle.provider, 'fireworks');
      // The envelope's `type` rides the trace (upstreamErrorReason.mjs); its
      // numeric `code` is the status again; its message is tested against the
      // wordings and named, never copied.
      assert.deepEqual(settle.trace.route.failed, [{ provider: 'fireworks-spot', status: 403, class: 'http_4xx', type: 'error', category: 'unrecognised' }]);
      assert.equal(JSON.stringify(settle).includes('spot capacity unavailable'), false, 'the error message never leaves');
    });

    await t.test('Spot does not answer before the deadline: cancelled, Standard serves, traced as a deadline', async () => {
      scenario({ spot: 'hang', deadline: { base_ms: 1000, per_1k_input_tokens_ms: 0, per_output_token_ms: 0, assumed_output_tokens: 0, max_ms: 1000 } });
      const res = await post(inboundPort, '/v1/chat/completions', CHAT(), { 'x-request-id': 'req-spot-deadline' });
      assert.equal(res.status, 200, res.raw);
      assert.ok(res.ms >= 900 && res.ms < 6000, `waited about the deadline, not for Spot (${res.ms} ms)`);
      assert.deepEqual(fw.seen.map((s) => s.body.model), [SPOT_ID, STANDARD_ID]);
      await waitFor(() => fw.hungCount() === 0, 'the Spot request to be cancelled, not left waiting');
      const settle = await settleOf('req-spot-deadline');
      assert.equal(settle.provider, 'fireworks');
      assert.deepEqual(settle.trace.route.failed, [{ provider: 'fireworks-spot', class: 'deadline' }]);
      assert.match(logs, /upstream fireworks-spot failed: first-token deadline after 1000 ms/);
    });

    await t.test('a deadline that is not hit changes nothing: Spot serves', async () => {
      scenario({ spot: 'ok', deadline: { base_ms: 4000, per_1k_input_tokens_ms: 200, per_output_token_ms: 25, assumed_output_tokens: 2048, max_ms: 180000 } });
      const res = await post(inboundPort, '/v1/chat/completions', CHAT(), { 'x-request-id': 'req-spot-in-time' });
      assert.equal(res.status, 200, res.raw);
      assert.equal(fw.seen.length, 1);
      const settle = await settleOf('req-spot-in-time');
      assert.equal(settle.provider, 'fireworks-spot');
      assert.deepEqual(settle.trace?.route?.failed ?? [], []);
    });

    await t.test('a Spot answer cut after it began is reported as a failed stream of the Spot provider', async () => {
      scenario({ spot: 'cut' });
      const before = hp.errors.length;
      const res = await post(inboundPort, '/v1/chat/completions', CHAT(), { 'x-request-id': 'req-spot-cut' }).catch((e) => ({ error: e }));
      assert.equal(fw.seen.length, 1, 'an answer that has begun is never replayed against Standard');
      const report = await waitFor(
        () => hp.errors.slice(before).find((e) => e.code === 'stream_failed'),
        `the stream_failed report\n${logs}`,
      );
      assert.equal(report.provider, 'fireworks-spot', 'hp can tell it was Spot that broke');
      const settle = await settleOf('req-spot-cut');
      assert.equal(settle.provider, 'fireworks-spot');
      assert.equal(settle.trace.stream_end, 'upstream_error');
      assert.ok(res.error || res.status === 200);
    });

    await t.test('a Spot candidate that names the Standard model is refused, and Standard serves', async () => {
      scenario({ spot: 'ok', spotModel: STANDARD_ID });
      const res = await post(inboundPort, '/v1/chat/completions', CHAT(), { 'x-request-id': 'req-spot-bad-id' });
      assert.equal(res.status, 200, res.raw);
      assert.equal(fw.seen.length, 1, 'one request: the Standard candidate\'s');
      const settle = await settleOf('req-spot-bad-id');
      assert.equal(settle.provider, 'fireworks', 'never settled as Spot');
      assert.ok(settle.trace.route.skipped.some((s) => s.provider === 'fireworks-spot'), 'the refusal is in the trace');
    });

    await t.test('/v1/messages: Spot serves the dialect on Fireworks\' own path, and the router-id echo is rewritten', async () => {
      scenario({ spot: 'ok' });
      const res = await post(inboundPort, '/v1/messages', { model: SLUG, max_tokens: 20, messages: [{ role: 'user', content: 'Say pong.' }] }, { 'x-request-id': 'req-spot-messages' });
      assert.equal(res.status, 200, res.raw);
      assert.equal(fw.seen.length, 1);
      assert.equal(fw.seen[0].path, '/inference/v1/messages');
      assert.equal(fw.seen[0].body.model, SPOT_ID);
      assert.ok(fw.seen[0].headers['x-session-affinity']);
      assert.equal(res.raw.includes('accounts/fireworks'), false, 'the router id Fireworks echoes here is hidden too');
      assert.equal(JSON.parse(res.raw).model, SLUG);
      const settle = await settleOf('req-spot-messages');
      assert.equal(settle.provider, 'fireworks-spot');
      assert.equal(settle.upstream_model, SPOT_ID);
    });

    await t.test('/v1/messages: a Spot 429 falls to Standard on the same dialect', async () => {
      scenario({ spot: 429 });
      const res = await post(inboundPort, '/v1/messages', { model: SLUG, max_tokens: 20, messages: [{ role: 'user', content: 'Say pong.' }] }, { 'x-request-id': 'req-spot-messages-429' });
      assert.equal(res.status, 200, res.raw);
      assert.deepEqual(fw.seen.map((s) => [s.path, s.body.model]), [['/inference/v1/messages', SPOT_ID], ['/inference/v1/messages', STANDARD_ID]]);
      const settle = await settleOf('req-spot-messages-429');
      assert.equal(settle.provider, 'fireworks');
      assert.deepEqual(settle.trace.route.failed, [{ provider: 'fireworks-spot', status: 429, class: 'http_4xx', retry_after: 60 }]);
    });

    await t.test('/v1/messages: the deadline bounds a Spot request there too', async () => {
      scenario({ spot: 'hang', deadline: { base_ms: 1000, max_ms: 1000 } });
      const res = await post(inboundPort, '/v1/messages', { model: SLUG, max_tokens: 20, stream: true, messages: [{ role: 'user', content: 'Say pong.' }] }, { 'x-request-id': 'req-spot-messages-deadline' });
      assert.equal(res.status, 200, res.raw);
      // The fallback's stream reached the caller whole: no error frame, the
      // closing event, and no wire id.
      assert.match(res.body, /"type":"message_stop"/);
      assert.doesNotMatch(res.body, /"type":"error"/);
      assert.equal(res.body.includes('accounts/fireworks'), false);
      const settle = await settleOf('req-spot-messages-deadline');
      assert.equal(settle.provider, 'fireworks');
      assert.equal(settle.output_tokens, 3, 'the Standard answer\'s own counts');
      assert.equal(settle.trace.stream_end, 'clean');
      assert.equal(settle.failure_code, undefined);
      assert.deepEqual(settle.trace.route.failed, [{ provider: 'fireworks-spot', class: 'deadline' }]);
    });
  } finally {
    child.kill('SIGKILL');
    await Promise.all([hp.server, or.server, fw.server].map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); })));
    rmSync(dir, { recursive: true, force: true });
  }
});
