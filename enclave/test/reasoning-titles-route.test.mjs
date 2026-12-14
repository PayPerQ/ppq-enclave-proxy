// End to end through the real server: a Claude chat answered by a direct
// Anthropic candidate reaches the client with its reasoning, and a caller that
// sends `x-ppq-reasoning-titles: 1` gets each paragraph behind a title from
// Claude Haiku 5.5 over the OpenRouter tunnel, or the paragraph's opening words
// when OpenRouter fails or Claude's answer fails mid-thought. The settle bills
// Claude's usage frame, never a title.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';

function haveOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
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
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function fakeHp({ key, cert }, upstreams) {
  const settles = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, upstreams,
      }));
    }
    if (req.url === '/enclave/settle') { settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles };
}

const PARAGRAPH_1 = "I'm working through the split: B is 0.85c and A is 1.02c.\n\n";
const PARAGRAPH_2 = "I'm weighing the rotation order now.\n\n";

const HALF_A_THOUGHT = "I'm checking the totals";

/**
 * Fake Anthropic: two summarized thinking paragraphs, then the answer. A
 * request whose message says `fail` gets half a paragraph, then an in-band
 * error.
 */
function fakeAnthropic({ key, cert }) {
  const sse = (obj) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse({ type: 'message_start', message: { id: 'msg_01', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', usage: { input_tokens: 30, output_tokens: 1 } } }));
    res.write(sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }));
    if (JSON.stringify(body.messages).includes('fail')) {
      res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: HALF_A_THOUGHT } }));
      res.end(sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      return;
    }
    for (const piece of [PARAGRAPH_1.slice(0, 20), PARAGRAPH_1.slice(20), PARAGRAPH_2]) {
      res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: piece } }));
    }
    res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'U0lHTkFUVVJFLVZBTFVF' } }));
    res.write(sse({ type: 'content_block_stop', index: 0 }));
    res.write(sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }));
    res.write(sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'A is about 355 tons.' } }));
    res.write(sse({ type: 'content_block_stop', index: 1 }));
    res.write(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 777 } }));
    res.end(sse({ type: 'message_stop' }));
  });
  return { server, seen };
}

/** Fake OpenRouter: answers the enclave's title calls; `failing` makes it a 503 */
function fakeOpenRouter({ key, cert }) {
  const seen = [];
  const state = { failing: false };
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    seen.push({ path: req.url, auth: req.headers.authorization, body });
    if (state.failing) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"down"}}'); }
    const text = String(body.messages?.[1]?.content ?? '');
    const title = text.includes('split') ? 'Solving for each field' : 'Weighing the rotation order';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'gen-title', choices: [{ index: 0, message: { role: 'assistant', content: title } }], usage: { prompt_tokens: 80, completion_tokens: 5 } }));
  });
  return { server, seen, state };
}

/** `signal` is the test's: a test that times out rejects here instead of hanging */
function chat(port, body, requestId, extraHeaders = {}, signal) {
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', rejectUnauthorized: false, agent: false, signal,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'x-credit-id': '00000000-0000-4000-8000-000000000001', 'x-query-source': 'web', 'x-request-id': requestId,
        ...extraHeaders,
      },
    }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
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

const frames = (text) =>
  text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
const reasoningOf = (text) => frames(text).map((f) => f.choices?.[0]?.delta?.reasoning ?? '').join('');
const contentOf = (text) => frames(text).map((f) => f.choices?.[0]?.delta?.content ?? '').join('');

test('Claude reasoning reaches the client, titled for a caller that asks', { skip: !haveOpenssl() && 'openssl not available', timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reasoning-titles-route-'));
  let child = null;
  const servers = [];
  // A hook, not a `finally`: it runs when the test times out too, which a
  // `finally` behind an await that never settles does not
  t.after(async () => {
    child?.kill('SIGKILL');
    for (const s of servers) s.closeAllConnections?.();
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    rmSync(dir, { recursive: true, force: true });
  });
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:api.anthropic.com',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tlsPair = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort, anthropicPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const hp = fakeHp(tlsPair, [{
    provider: 'anthropic', api_style: 'anthropic', key_ref: 'anthropic', host: 'api.anthropic.com',
    path: '/v1/messages', upstream_model: 'claude-sonnet-5-5', or_slug: 'anthropic/claude-sonnet-5.5',
  }]);
  const an = fakeAnthropic(tlsPair);
  const or = fakeOpenRouter(tlsPair);
  servers.push(hp.server, an.server, or.server);
  await Promise.all([listen(hp.server, hpPort), listen(an.server, anthropicPort), listen(or.server, orPort)]);

  child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      ANTHROPIC_PORT: String(anthropicPort), ANTHROPIC_API_KEY: 'test-anthropic-key',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  const body = JSON.stringify({
    model: 'anthropic/claude-sonnet-5.5', stream: true, reasoning_effort: 'high',
    messages: [{ role: 'user', content: 'Work out each field.' }],
  });

  await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

  // 1. No header: Claude's own text, untitled, and no title call
  const plain = await chat(inboundPort, body, 'req-plain', {}, t.signal);
  assert.equal(plain.status, 200, `served by the direct candidate\n${logs}`);
  assert.deepEqual(an.seen[0].body.thinking, { type: 'adaptive', display: 'summarized' }, 'the summary is asked for');
  assert.equal(reasoningOf(plain.text), PARAGRAPH_1 + PARAGRAPH_2);
  assert.equal(contentOf(plain.text), 'A is about 355 tons.');
  assert.equal(or.seen.length, 0, 'no title call without the header');
  assert.ok(!plain.text.includes('U0lHTkFUVVJFLVZBTFVF'), 'the signature never reaches the client');

  // 2. With the header: each paragraph behind its Claude Haiku 5.5 title
  const titled = await chat(inboundPort, body, 'req-titled', { 'x-ppq-reasoning-titles': '1' }, t.signal);
  assert.equal(titled.status, 200, logs);
  assert.equal(
    reasoningOf(titled.text),
    `**Solving for each field**\n\n${PARAGRAPH_1}**Weighing the rotation order**\n\n${PARAGRAPH_2}`,
  );
  assert.equal(contentOf(titled.text), 'A is about 355 tons.');
  assert.equal(or.seen.length, 2, 'one title call per paragraph');
  for (const call of or.seen) {
    assert.equal(call.path, '/api/v1/chat/completions');
    assert.equal(call.auth, 'Bearer or-test-key', 'PayPerQ’s own OpenRouter key');
    assert.equal(call.body.model, 'anthropic/claude-haiku-5.5');
    assert.deepEqual(call.body.reasoning, { enabled: false }, 'Haiku answers without thinking');
    assert.deepEqual(call.body.provider, { zdr: true });
  }
  // Every client frame still carries the public slug
  for (const f of frames(titled.text).filter((x) => x.choices?.length > 0)) {
    assert.equal(f.model, 'anthropic/claude-sonnet-5.5');
  }
  const settle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-titled'), `the settle\n${logs}`);
  assert.equal(settle.output_tokens, 777, 'billed from Claude’s usage frame');
  assert.equal(settle.input_tokens, 30);

  // 3. OpenRouter down: the opening words of each paragraph instead
  or.state.failing = true;
  const fallback = await chat(inboundPort, body, 'req-fallback', { 'x-ppq-reasoning-titles': '1' }, t.signal);
  assert.equal(fallback.status, 200, logs);
  assert.equal(
    reasoningOf(fallback.text),
    `**I'm working through the split**\n\n${PARAGRAPH_1}**I'm weighing the rotation order now**\n\n${PARAGRAPH_2}`,
  );
  assert.equal(contentOf(fallback.text), 'A is about 355 tons.');

  // 4. The caller opted out: nothing relayed, nothing titled
  const optedOut = await chat(
    inboundPort,
    JSON.stringify({ ...JSON.parse(body), include_reasoning: false }),
    'req-optout',
    { 'x-ppq-reasoning-titles': '1' },
    t.signal,
  );
  assert.equal(optedOut.status, 200, logs);
  assert.deepEqual(an.seen.at(-1).body.thinking, { type: 'adaptive' });
  assert.equal(reasoningOf(optedOut.text), '');
  // 5. An in-band error after half a paragraph: that paragraph goes out with
  // its fallback title and the error right behind it, with no title asked
  const titleCalls = or.seen.length;
  const failed = await chat(
    inboundPort,
    JSON.stringify({ ...JSON.parse(body), messages: [{ role: 'user', content: 'fail mid-thought' }] }),
    'req-inband-error',
    { 'x-ppq-reasoning-titles': '1' },
    t.signal,
  );
  assert.equal(reasoningOf(failed.text), `**${HALF_A_THOUGHT}**\n\n${HALF_A_THOUGHT}`, `${failed.text}\n${logs}`);
  assert.match(failed.text, /"error"/, 'the error reaches the client');
  assert.ok(failed.text.indexOf(HALF_A_THOUGHT) < failed.text.indexOf('"error"'), 'behind the reasoning');
  assert.equal(or.seen.length, titleCalls, 'no title call once the answer failed');
});

// OpenRouter's stream for Claude, shaped as it came on 2026-12-14 for Claude
// Sonnet 5.5 with a web search (see reasoningTitles.test.mjs)
const OR_PARA_1 = "I need this year's protocol changes, so I'll search first.\n\n";
const OR_PARA_2 = "I'm now weighing each coin's monetary policy.\n\n";
const OR_SIGNATURE = 'U0lHTkFUVVJFLU9QRU5ST1VURVI=';

/**
 * Fake OpenRouter for a Claude chat served there: two thinking blocks with the
 * search's citations between them, then the answer. A Claude Haiku 5.5 request is
 * a title call; `failing` makes those a 503. `servedModel` names another model
 * on every frame, as when OpenRouter falls back to one
 */
function fakeOpenRouterServingClaude({ key, cert }) {
  const chats = [];
  const titles = [];
  const state = { failing: false, servedModel: null };
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (body.model === 'anthropic/claude-haiku-5.5') {
      titles.push(body);
      if (state.failing) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"down"}}'); }
      const text = String(body.messages?.[1]?.content ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: text.includes('search') ? 'Searching for this year’s changes' : 'Weighing monetary policy' } }] }));
    }
    chats.push(body);
    const envelope = { id: 'gen-or-1', object: 'chat.completion.chunk', created: 1, model: state.servedModel ?? body.model, provider: 'Google' };
    const frame = (delta, finish = null, extra = {}) =>
      `data: ${JSON.stringify({ ...envelope, choices: [{ index: 0, delta: { role: 'assistant', content: '', ...delta }, finish_reason: finish }], ...extra })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': OPENROUTER PROCESSING\n\n');
    res.write(frame({ reasoning: OR_PARA_1, reasoning_details: [{ type: 'reasoning.text', text: OR_PARA_1, signature: OR_SIGNATURE, format: 'anthropic-claude-v1', index: 0 }] }));
    res.write(frame({ annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/halving', title: 'Halving', start_index: 0, end_index: 0 } }] }));
    res.write(frame({ reasoning: OR_PARA_2 }));
    res.write(frame({ content: 'Bitcoin is capped at 21M.' }));
    res.write(frame({ reasoning: null }, 'stop'));
    res.write(frame({}, 'stop', { usage: { prompt_tokens: 90, completion_tokens: 777, total_tokens: 867, cost: 0.0123 } }));
    res.end('data: [DONE]\n\n');
  });
  return { server, chats, titles, state };
}

test('Claude with a web search, served by OpenRouter: titled for a caller that asks', { skip: !haveOpenssl() && 'openssl not available', timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reasoning-titles-or-route-'));
  let child = null;
  const servers = [];
  t.after(async () => {
    child?.kill('SIGKILL');
    for (const s of servers) s.closeAllConnections?.();
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    rmSync(dir, { recursive: true, force: true });
  });
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:api.anthropic.com',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tlsPair = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort, anthropicPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  // The direct candidate is offered, and skipped for the search
  const hp = fakeHp(tlsPair, [{
    provider: 'anthropic', api_style: 'anthropic', key_ref: 'anthropic', host: 'api.anthropic.com',
    path: '/v1/messages', upstream_model: 'claude-sonnet-5-5', or_slug: 'anthropic/claude-sonnet-5.5',
  }]);
  const or = fakeOpenRouterServingClaude(tlsPair);
  servers.push(hp.server, or.server);
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort)]);

  child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENROUTER_API_KEY: 'or-test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      ANTHROPIC_PORT: String(anthropicPort), ANTHROPIC_API_KEY: 'test-anthropic-key',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  const body = JSON.stringify({
    model: 'anthropic/claude-sonnet-5.5', stream: true, reasoning_effort: 'high', plugins: [{ id: 'web' }],
    messages: [{ role: 'user', content: 'Compare the coins, checking the web first.' }],
  });

  await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

  // 1. No header: OpenRouter's reasoning as it came, and no title call
  const plain = await chat(inboundPort, body, 'req-or-plain', {}, t.signal);
  assert.equal(plain.status, 200, logs);
  assert.match(plain.text, /web_search_requires_openrouter/, 'the direct candidate was skipped for the search');
  assert.equal(or.chats.length, 1, 'served by OpenRouter');
  assert.equal(reasoningOf(plain.text), OR_PARA_1 + OR_PARA_2);
  assert.equal(or.titles.length, 0, 'no title call without the header');

  // 2. With the header: each paragraph behind its title, the citations and the
  // answer as they came, the bill from OpenRouter's usage frame
  const titled = await chat(inboundPort, body, 'req-or-titled', { 'x-ppq-reasoning-titles': '1' }, t.signal);
  assert.equal(titled.status, 200, logs);
  assert.equal(
    reasoningOf(titled.text),
    `**Searching for this year’s changes**\n\n${OR_PARA_1}**Weighing monetary policy**\n\n${OR_PARA_2}`,
  );
  assert.equal(contentOf(titled.text), 'Bitcoin is capped at 21M.');
  assert.ok(titled.text.includes('https://example.com/halving'), 'the citations reach the client');
  assert.ok(titled.text.indexOf('https://example.com/halving') < titled.text.indexOf('Weighing monetary policy'), 'between the two blocks');
  assert.equal(or.titles.length, 2, 'one title call per paragraph');
  for (const call of or.titles) assert.deepEqual(call.provider, { zdr: true });
  for (const f of frames(titled.text).filter((x) => x.choices?.length > 0)) {
    assert.equal(f.model, 'anthropic/claude-sonnet-5.5');
  }
  // `reasoning_details` reach the client as OpenRouter sent them: Claude's
  // own text and its signature, so a replay still verifies
  const details = frames(titled.text).flatMap((f) => f.choices?.[0]?.delta?.reasoning_details ?? []);
  assert.deepEqual(details, [{ type: 'reasoning.text', text: OR_PARA_1, signature: OR_SIGNATURE, format: 'anthropic-claude-v1', index: 0 }]);
  const settle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-or-titled'), `the settle\n${logs}`);
  assert.equal(settle.output_tokens, 777, 'billed from OpenRouter’s usage frame, never a title');

  // 3. Title calls failing: the opening words of each paragraph instead
  or.state.failing = true;
  const fallback = await chat(inboundPort, body, 'req-or-fallback', { 'x-ppq-reasoning-titles': '1' }, t.signal);
  assert.equal(fallback.status, 200, logs);
  assert.equal(
    reasoningOf(fallback.text),
    `**I need this year's protocol changes, so I'll search first**\n\n${OR_PARA_1}**I'm now weighing each coin's monetary policy**\n\n${OR_PARA_2}`,
  );
  or.state.failing = false;

  // 4. Not a Claude model: left alone, even with the header
  const titleCalls = or.titles.length;
  const gpt = await chat(
    inboundPort,
    JSON.stringify({ ...JSON.parse(body), model: 'openai/gpt-5.5' }),
    'req-or-gpt',
    { 'x-ppq-reasoning-titles': '1' },
    t.signal,
  );
  assert.equal(gpt.status, 200, logs);
  assert.equal(reasoningOf(gpt.text), OR_PARA_1 + OR_PARA_2);
  assert.equal(or.titles.length, titleCalls, 'no title call for another model');

  // 5. The caller opted out of reasoning: no stage, nothing titled
  const optedOut = await chat(
    inboundPort,
    JSON.stringify({ ...JSON.parse(body), include_reasoning: false }),
    'req-or-optout',
    { 'x-ppq-reasoning-titles': '1' },
    t.signal,
  );
  assert.equal(optedOut.status, 200, logs);
  assert.equal(or.titles.length, titleCalls, 'no title call for a caller that opted out');

  // 6. Claude asked for, another model served (an OpenRouter fallback): its
  // reasoning never reaches the title model, and goes out as it came
  or.state.servedModel = 'deepseek/deepseek-r1';
  const fellBack = await chat(inboundPort, body, 'req-or-fallback-model', { 'x-ppq-reasoning-titles': '1' }, t.signal);
  or.state.servedModel = null;
  assert.equal(fellBack.status, 200, logs);
  assert.equal(reasoningOf(fellBack.text), OR_PARA_1 + OR_PARA_2);
  assert.equal(or.titles.length, titleCalls, 'no title call for a model that is not Claude');
});
