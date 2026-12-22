// The Messages and Responses relay recorded nothing about how the upstream
// ended the answer: `upstream_outcome` was set on the chat path only. So a
// request Anthropic refused (`stop_reason: "refusal"`) on `/v1/messages`, the
// route Claude Code speaks, settled as an ordinary answer and horse-power
// never counted it. Measured on production 2026-12-15..22: 57,847 Claude
// requests on `/v1/messages` and 745 on `/v1/responses`, none with an outcome,
// against 687 recorded refusals on the chat route in the same week.
//
// This drives the real server against a fake horse-power and a fake
// OpenRouter and asserts what hp RECEIVES on the settle: the provider's stop
// reason, and the refusal's category from Anthropic's `stop_details`, never
// its explanation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';

const SECRET = 'This request was declined because it quotes my secret prompt';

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

function fakeHp({ key, cert }) {
  const settles = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, upstreams: [],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    res.writeHead(req.url === '/enclave/error' ? 204 : 404); res.end();
  });
  return { server, settles };
}

const sse = (events) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const MESSAGE = (over) => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: { input_tokens: 5, output_tokens: 1 }, ...over,
});
const REFUSAL = { type: 'refusal', category: 'cyber', explanation: SECRET };

/** Fake OpenRouter: answers the next request with what `next` holds. */
function fakeOpenRouter({ key, cert }) {
  const state = { next: null, paths: [] };
  const server = https.createServer({ key, cert }, async (req, res) => {
    await readJson(req);
    state.paths.push(req.url);
    const { contentType, body } = state.next;
    res.writeHead(200, { 'content-type': contentType });
    res.end(body);
  });
  return { server, state };
}

function post(port, path, requestId, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'x-credit-id': '00000000-0000-4000-8000-000000000001', 'x-query-source': 'api', 'x-request-id': requestId,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end(body);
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

test('the Messages and Responses relay report how the upstream ended the answer', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-upstream-outcome-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tlsPair = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const hp = fakeHp(tlsPair);
  const or = fakeOpenRouter(tlsPair);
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
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const settleOf = (id) => waitFor(() => hp.settles.find((s) => s.request_id === id), `the settle of ${id}\n${logs}`);
  const messages = (id, stream) => post(inboundPort, '/v1/messages', id, {
    model: 'anthropic/claude-opus-5.5', max_tokens: 64, stream, messages: [{ role: 'user', content: 'hi' }],
  });

  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    // An ordinary answer: the provider's own stop reason, and no refusal.
    or.state.next = { contentType: 'application/json', body: JSON.stringify(MESSAGE()) };
    const ok = await messages('msg-ok', false);
    assert.equal(ok.status, 200, ok.body);
    assert.deepEqual((await settleOf('msg-ok')).trace?.upstream_outcome, { native_finish_reason: 'end_turn' });

    // Refused before any output, non-streaming.
    or.state.next = {
      contentType: 'application/json',
      body: JSON.stringify(MESSAGE({ content: [], stop_reason: 'refusal', stop_details: REFUSAL, usage: { input_tokens: 5, output_tokens: 0 } })),
    };
    const refused = await messages('msg-refused', false);
    assert.equal(refused.status, 200);
    assert.equal(JSON.parse(refused.body).stop_reason, 'refusal', 'the caller still gets the provider\'s answer verbatim');
    const refusedSettle = await settleOf('msg-refused');
    assert.deepEqual(refusedSettle.trace?.upstream_outcome, { native_finish_reason: 'refusal', refusal_category: 'cyber' });
    assert.equal(JSON.stringify(refusedSettle).includes('secret'), false, 'the explanation is never reported');

    // Refused partway through a stream.
    or.state.next = {
      contentType: 'text/event-stream',
      body: sse([
        ['message_start', { type: 'message_start', message: MESSAGE({ content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } }) }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Sure, first' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'refusal', stop_sequence: null, stop_details: { ...REFUSAL, category: 'bio' } }, usage: { output_tokens: 3 } }],
        ['message_stop', { type: 'message_stop' }],
      ]),
    };
    const midStream = await messages('msg-midstream', true);
    assert.equal(midStream.status, 200);
    const midSettle = await settleOf('msg-midstream');
    assert.deepEqual(midSettle.trace?.upstream_outcome, { native_finish_reason: 'refusal', refusal_category: 'bio' });
    assert.equal(JSON.stringify(midSettle).includes('secret'), false);

    // Responses: an answer the provider's filter ended.
    or.state.next = {
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'resp_1', object: 'response', status: 'incomplete', model: 'openai/gpt-5.6', incomplete_details: { reason: 'content_filter' },
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }],
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
      }),
    };
    const resp = await post(inboundPort, '/v1/responses', 'resp-filtered', { model: 'openai/gpt-5.6', input: 'hi' });
    assert.equal(resp.status, 200, resp.body);
    assert.equal((await settleOf('resp-filtered')).trace?.upstream_outcome?.finish_reason, 'content_filter');
  } finally {
    child.kill('SIGKILL');
    hp.server.close();
    or.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
