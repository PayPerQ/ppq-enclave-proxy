// horse-power #1571: a `venice-claude` candidate serves a Claude model on
// Venice's chat wire, ahead of Respan. On /v1/messages the body is translated
// (Claude mode: cache marks, signed thinking, effort) and the answer comes
// back as Anthropic SSE with a signed thinking block; on /v1/chat/completions
// the chat body is shaped and relayed. A request this wire cannot carry, and
// a failed attempt, are served by the next candidate. Driven end to end like
// messages-direct-respan.test.mjs.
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

const WIRE = 'claude-sonnet-5-5';
const RESPAN_WIRE = 'anthropic/claude-sonnet-5-5';
const SLUG = 'anthropic/claude-sonnet-5.5';
const RESPAN_HOST = 'gateway.respan.ai';

function fakeHp({ key, cert }) {
  const settles = [];
  const errors = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, web_search: false, max_tokens_cap: 4000,
        upstreams: [
          { provider: 'venice-claude', api_style: 'openai', host: 'api.venice.ai', path: '/api/v1/chat/completions', key_ref: 'venice',
            upstream_model: WIRE, or_slug: SLUG, supports_tools: true, supports_image_input: true, max_images_per_message: 10, zdr: false },
          { provider: 'respan', api_style: 'anthropic', host: RESPAN_HOST, path: '/v1/messages', key_ref: 'respan',
            upstream_model: RESPAN_WIRE, or_slug: SLUG, supports_tools: true, supports_image_input: true, zdr: false },
          { provider: 'openrouter', api_style: 'openai', host: 'openrouter.ai', path: '/api/v1/chat/completions', key_ref: 'openrouter', upstream_model: SLUG },
        ],
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { errors.push(body); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles, errors };
}

const sse = (ev) => `data: ${typeof ev === 'string' ? ev : JSON.stringify(ev)}\n\n`;
const chunk = (delta, extra = {}) => ({ id: 'msg_venice', object: 'chat.completion.chunk', model: WIRE, choices: [{ index: 0, delta, ...extra }] });
const thought = (text, signature) => ({ type: 'reasoning.text', format: 'anthropic-claude-v1', index: 0, text, ...(signature ? { signature } : {}) });
// The shape Venice streams for Claude (probed 2026-12-11): reasoning text
// beside its `reasoning_details` entry, the signature on a last entry with
// empty text, the usage on a frame with no choices.
const VENICE_FRAMES = [
  chunk({ role: 'assistant' }),
  chunk({ reasoning_content: 'I should list.', reasoning_details: [thought('I should list.')], content: '' }),
  chunk({ reasoning_details: [thought('', 'sig-venice')], content: `Using ${WIRE}.` }),
  chunk({ tool_calls: [{ index: 0, id: 'toolu_v1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] }),
  chunk({}, { finish_reason: 'tool_calls' }),
  { id: 'msg_venice', object: 'chat.completion.chunk', model: WIRE, choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40, cache_creation_input_tokens: 60, cache_write_tokens: 60, cache_creation_5m_input_tokens: 60 } }, cost: { usd: 0.01 } },
  '[DONE]',
];

function fakeVenice({ key, cert }) {
  let mode = 'stream';
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, headers: req.headers, body });
    if (mode === 'status429') {
      res.writeHead(429, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const f of VENICE_FRAMES) res.write(sse(f));
    res.end();
  });
  return { server, seen, setMode: (m) => { mode = m; } };
}

const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
function fakeRespan({ key, cert }) {
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(ev('message_start', { message: { id: 'msg_respan', type: 'message', role: 'assistant', model: RESPAN_WIRE, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } }));
    res.write(ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
    res.write(ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'from respan' } }));
    res.write(ev('content_block_stop', { index: 0 }));
    res.write(ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }));
    res.write(ev('message_stop', {}));
    res.end();
  });
  return { server, seen };
}

function fakeOpenRouter({ key, cert }) {
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    seen.push({ path: req.url });
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'unexpected' } }));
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

/** Parse an SSE body into its `data:` objects. */
const dataOf = (body) => body.split('\n\n').filter(Boolean)
  .map((block) => block.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim())
  .filter((d) => d && d !== '[DONE]')
  .map((d) => JSON.parse(d));

const MESSAGES_REQ = (extra = {}) => ({
  model: SLUG, max_tokens: 2000, stream: true,
  system: [{ type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } }],
  tools: [{ name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }],
  thinking: { type: 'adaptive', display: 'summarized' },
  output_config: { effort: 'high' },
  context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
  metadata: { user_id: 'claude-code-session' },
  messages: [
    { role: 'user', content: 'where am i' },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'Check the cwd.', signature: 'sig-earlier' },
      { type: 'tool_use', id: 'toolu_0', name: 'Bash', input: { command: 'pwd' } },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_0', content: '/home' },
      { type: 'text', text: 'now list them', cache_control: { type: 'ephemeral' } },
    ] },
  ],
  ...extra,
});

test('a venice-claude candidate serves Claude on both routes, and yields to the next candidate (horse-power #1571)', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'venice-claude-direct-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', `subjectAltName=DNS:localhost,DNS:api.venice.ai,DNS:${RESPAN_HOST}`,
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort, venicePort, respanPort] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const or = fakeOpenRouter(tls);
  const venice = fakeVenice(tls);
  const respan = fakeRespan(tls);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(venice.server, venicePort), listen(respan.server, respanPort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      VENICE_PORT: String(venicePort), VENICE_API_KEY: 'venice-test-key',
      RESPAN_PORT: String(respanPort), RESPAN_API_KEY: 'respan-test-key',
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

    // 1. /v1/messages: translated to Venice's chat wire, answered as Anthropic SSE.
    const direct = await post(inboundPort, '/v1/messages', MESSAGES_REQ(), { 'x-request-id': 'req-messages', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'claude-code-20250219' });
    assert.equal(direct.status, 200, `${direct.body}\n${logs}`);
    const got = dataOf(direct.body);
    assert.deepEqual(got.map((e) => e.type), [
      'message_start',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'message_delta', 'message_stop',
    ], direct.body);
    assert.equal(got[0].message.model, SLUG, 'the wire id is rewritten to the public slug');
    assert.deepEqual(got[1].content_block, { type: 'thinking', thinking: '', signature: '' });
    assert.deepEqual(got[2].delta, { type: 'thinking_delta', thinking: 'I should list.' });
    assert.deepEqual(got[3].delta, { type: 'signature_delta', signature: 'sig-venice' });
    assert.equal(got[6].delta.text, `Using ${WIRE}.`, 'the wire id inside generated text is left alone');
    assert.deepEqual(got[8].content_block, { type: 'tool_use', id: 'toolu_v1', name: 'Bash', input: {} });
    assert.equal(got[11].delta.stop_reason, 'tool_use');
    assert.deepEqual(got[11].usage, {
      input_tokens: 20, output_tokens: 30, cache_read_input_tokens: 40, cache_creation_input_tokens: 60,
      cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 0 },
    });
    assert.equal(respan.seen.length, 0);
    assert.equal(or.seen.length, 0);

    const sent = venice.seen.at(-1);
    assert.equal(sent.path, '/api/v1/chat/completions');
    assert.equal(sent.headers.authorization, 'Bearer venice-test-key');
    assert.equal(sent.headers['anthropic-beta'], undefined);
    assert.equal(sent.body.model, WIRE);
    assert.equal(sent.body.reasoning_effort, 'high');
    assert.equal(sent.body.reasoning, undefined);
    assert.deepEqual(sent.body.venice_parameters, { include_venice_system_prompt: false });
    assert.deepEqual(sent.body.stream_options, { include_usage: true });
    assert.equal(sent.body.metadata, undefined);
    assert.equal(sent.body.context_management, undefined);
    assert.deepEqual(sent.body.messages, [
      { role: 'system', content: [{ type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } }] },
      { role: 'user', content: 'where am i' },
      {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'toolu_0', type: 'function', function: { name: 'Bash', arguments: '{"command":"pwd"}' } }],
        reasoning_details: [{ type: 'reasoning.text', text: 'Check the cwd.', signature: 'sig-earlier', format: 'anthropic-claude-v1', index: 0 }],
      },
      { role: 'tool', tool_call_id: 'toolu_0', content: '/home' },
      { role: 'user', content: [{ type: 'text', text: 'now list them', cache_control: { type: 'ephemeral' } }] },
    ]);

    const settle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-messages'), `the settle\n${logs}`);
    assert.equal(settle.endpoint, 'messages');
    assert.equal(settle.provider, 'venice-claude');
    assert.equal(settle.route, 'direct');
    assert.equal(settle.direct_provider, 'venice-claude');
    assert.equal(settle.model, SLUG);
    assert.equal(settle.upstream_model, WIRE);
    assert.equal(settle.served_model, WIRE);
    assert.equal(settle.input_tokens, 20);
    assert.equal(settle.cache_read_tokens, 40);
    assert.equal(settle.cache_write_tokens, 60);
    assert.equal(settle.output_tokens, 30);
    assert.equal(settle.trace?.route?.chosen, 'venice-claude');

    // 2. A request this wire cannot carry is served by the next candidate, as sent.
    const forced = await post(inboundPort, '/v1/messages', MESSAGES_REQ({ tool_choice: { type: 'any' } }), { 'x-request-id': 'req-forced', 'anthropic-version': '2023-06-01' });
    assert.equal(forced.status, 200, `${forced.body}\n${logs}`);
    assert.match(forced.body, /from respan/);
    assert.equal(venice.seen.length, 1, 'never sent to Venice');
    assert.deepEqual(respan.seen.at(-1).body.tool_choice, { type: 'any' });
    assert.equal(respan.seen.at(-1).body.messages[1].content[0].signature, 'sig-earlier');
    const forcedSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-forced'), `the Respan settle\n${logs}`);
    assert.equal(forcedSettle.provider, 'respan');

    // 3. /v1/chat/completions: the chat body, shaped; the answer relayed.
    const chat = await post(inboundPort, '/v1/chat/completions', {
      model: SLUG, stream: true, reasoning: { effort: 'medium' },
      messages: [
        { role: 'system', content: 'Be terse.', cache_control: { type: 'ephemeral' } },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello', reasoning: 'earlier', reasoning_details: [{ type: 'reasoning.text', text: 'earlier', signature: 'sig-chat', format: 'anthropic-claude-v1', index: 0 }] },
        { role: 'user', content: 'list files' },
      ],
    }, { 'x-request-id': 'req-chat' });
    assert.equal(chat.status, 200, `${chat.body}\n${logs}`);
    const chunks = dataOf(chat.body);
    assert.equal(chunks.every((c) => c.model === undefined || c.model === SLUG), true, chat.body);
    assert.equal(chunks[1].choices[0].delta.reasoning, 'I should list.', 'reasoning is mirrored for the client');
    assert.equal(chunks[2].choices[0].delta.reasoning_details[0].signature, 'sig-venice', 'the signed entry reaches the client');
    assert.equal(chunks[2].choices[0].delta.content, `Using ${WIRE}.`, 'the wire id inside generated text is left alone');
    const chatSent = venice.seen.at(-1).body;
    assert.equal(venice.seen.length, 2);
    assert.equal(chatSent.model, WIRE);
    assert.equal(chatSent.reasoning_effort, 'medium');
    assert.deepEqual(chatSent.messages[0], { role: 'system', content: [{ type: 'text', text: 'Be terse.', cache_control: { type: 'ephemeral' } }] });
    assert.deepEqual(chatSent.messages[2], { role: 'assistant', content: 'hello', reasoning_details: [{ type: 'reasoning.text', text: 'earlier', signature: 'sig-chat', format: 'anthropic-claude-v1', index: 0 }] });
    const chatSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-chat'), `the chat settle\n${logs}`);
    assert.equal(chatSettle.provider, 'venice-claude');
    assert.equal(chatSettle.input_tokens, 120, 'the chat wire reports the prompt whole');
    assert.equal(chatSettle.cache_read_tokens, 40);
    assert.equal(chatSettle.cache_write_tokens, 60);
    assert.equal(chatSettle.output_tokens, 30);
    assert.equal(chatSettle.served_model, WIRE);

    // 4. A refused attempt (rate limit) is served by the next candidate.
    venice.setMode('status429');
    const limited = await post(inboundPort, '/v1/messages', MESSAGES_REQ(), { 'x-request-id': 'req-limited', 'anthropic-version': '2023-06-01' });
    assert.equal(limited.status, 200, `${limited.body}\n${logs}`);
    assert.match(limited.body, /from respan/);
    assert.equal(venice.seen.length, 3, 'Venice was tried first');
    const limitedSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-limited'), `the fallback settle\n${logs}`);
    assert.equal(limitedSettle.provider, 'respan');
    assert.equal(or.seen.length, 0, 'OpenRouter was never asked');
  } finally {
    child.kill('SIGKILL');
    await Promise.all([hp, or, venice, respan].map((s) => new Promise((r) => s.server.close(r))));
    rmSync(dir, { recursive: true, force: true });
  }
});
