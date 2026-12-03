// Abliteration AI's failed answers, through the real server (horse-power #1371).
//
// A failed direct response is drained unread for every other provider. For
// this one the error envelope is read (directFailureBody.mjs), because its 403
// means two different things: its platform safety filter refused the caller's
// content (answered 400, nothing to retry, not an incident), or our own key
// lacks a permission (answered 503 and reported). The claim worth pinning is
// behavioural, so this drives the server against a fake hp, a fake provider
// and a fake OpenRouter that must never be called.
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

// The model Venice never hosted: the provider's own namespace, one upstream.
const M = 'abliteration/abliterated-model';
const candidate = {
  provider: 'abliteration', api_style: 'openai', host: 'api.abliteration.ai', path: '/v1/chat/completions',
  key_ref: 'abliteration', upstream_model: 'abliterated-model', or_slug: M,
  supports_tools: true, supports_image_input: true, zdr: false,
};
// A model Venice also hosts: two upstreams, Abliteration AI first and Venice
// behind it (hp's candidate order).
const SHARED = 'abliteration/abliterated-model-large-flash';
// The id it was first published under. hp still accepts it as an alias and
// resolves it to SHARED; a stale client may still send it.
const SHARED_LEGACY = 'venice/abliteration-abliterated-model-large-flash';
const sharedCandidates = [
  { ...candidate, upstream_model: 'abliterated-model-large-flash', or_slug: SHARED },
  {
    provider: 'venice', api_style: 'openai', host: 'api.venice.ai', path: '/api/v1/chat/completions',
    key_ref: 'venice', upstream_model: 'abliteration-abliterated-model-large-flash', or_slug: SHARED,
    supports_tools: true, supports_image_input: true, max_images_per_message: 4, zdr: false,
  },
  { provider: 'openrouter' },
];

function fakeHp(tls) {
  const state = { upstreams: [], errors: [], settles: [] };
  const server = https.createServer(tls, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        // The old id is an alias: hp resolves it to the published one.
        resolved_model: body.model === SHARED_LEGACY ? SHARED : body.model,
        is_free: false, upstreams: state.upstreams, direct_only: null,
      }));
    }
    if (req.url === '/enclave/settle') { state.settles.push(body); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { state.errors.push(body); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, state };
}

/** A fake upstream whose status and raw error body the test sets; `hang` leaves the body open. */
function fakeUpstream(tls, okBody) {
  const state = { slow: 0, cancelled: 0, finished: 0, status: 200, errorBody: '{"error":{"message":"no","code":"x","type":"internal_error"}}', hang: false, calls: 0, lastBody: null, auth: null };
  const server = https.createServer(tls, async (req, res) => {
    state.lastBody = await readJson(req);
    state.auth = req.headers.authorization;
    state.calls += 1;
    // A slow answer, so a client can leave while it is still coming. `slow`
    // is the delay in ms before the rest of the answer; `cancelled` counts
    // the answers this upstream saw cut off before it had finished.
    if (state.slow && state.status < 400) {
      const body = state.okBody ?? okBody;
      let finished = false;
      res.on('close', () => { if (!finished) state.cancelled += 1; });
      const finish = (last) => { finished = true; state.finished += 1; res.end(last); };
      if (state.lastBody.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (o) => `data: ${JSON.stringify(o)}\n\n`;
        res.write(frame({ id: body.id, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'first ' }, finish_reason: null }] }));
        setTimeout(() => {
          if (res.destroyed) return;
          res.write(frame({ id: body.id, model: body.model, choices: [{ index: 0, delta: { content: 'rest' }, finish_reason: 'stop' }] }));
          res.write(frame({ id: body.id, model: body.model, choices: [], usage: body.usage }));
          finish('data: [DONE]\n\n');
        }, state.slow);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.flushHeaders();
        setTimeout(() => { if (!res.destroyed) finish(JSON.stringify(body)); }, state.slow);
      }
      return;
    }
    res.writeHead(state.status, { 'content-type': 'application/json' });
    if (state.status < 400) return res.end(JSON.stringify(state.okBody ?? okBody));
    if (state.hang) return res.write(state.errorBody.slice(0, 5));
    res.end(state.errorBody);
  });
  return { server, state };
}

function chat(port, body) {
  const payload = JSON.stringify({ stream: false, ...body });
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        'x-credit-id': '00000000-0000-4000-8000-000000000001', 'x-query-source': 'api',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    r.end(payload);
  });
}

/** A request the client walks away from: after its first byte, or after `afterMs`. */
function abandonedChat(port, body, { afterMs } = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        'x-credit-id': '00000000-0000-4000-8000-000000000001', 'x-query-source': 'api',
      },
    }, (res) => {
      if (afterMs !== undefined) return;
      res.once('data', () => { r.destroy(); resolve(); });
    });
    r.on('error', (e) => (r.destroyed ? resolve() : reject(e)));
    r.end(payload);
    if (afterMs !== undefined) setTimeout(() => { r.destroy(); resolve(); }, afterMs);
  });
}

/** A /v1/messages request (Anthropic's dialect); `abandon` walks away at the first byte. */
function messagesCall(port, body, { abandon = false } = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'anthropic-version': '2023-06-01',
        'x-credit-id': '00000000-0000-4000-8000-000000000001', 'x-query-source': 'api',
      },
    }, (res) => {
      if (abandon) return res.once('data', () => { r.destroy(); resolve({ status: res.statusCode }); });
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on('error', (e) => (r.destroyed ? resolve({}) : reject(e)));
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

const hi = [{ role: 'user', content: 'hi' }];
const envelope = (code, type, message = 'said the provider') => JSON.stringify({ error: { code, type, message, param: null, request_id: 'req_1', doc_url: null } });

test('abliteration: failed answers are told apart, the shared ids fall back to Venice, OpenRouter is never asked', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'abliteration-refusal-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:api.abliteration.ai,DNS:api.venice.ai',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const tls = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  const [inboundPort, hpPort, orPort, ablPort, venicePort] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()]);
  const hp = fakeHp(tls);
  const or = fakeUpstream(tls, {
    id: 'gen-1', object: 'chat.completion', model: 'openai/gpt-4.1-mini',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from openrouter' } }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
  const abl = fakeUpstream(tls, {
    id: 'chatcmpl-1', object: 'chat.completion', model: 'abliterated-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from abliteration' } }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } },
  });
  const venice = fakeUpstream(tls, {
    id: 'v-1', object: 'chat.completion', model: 'abliteration-abliterated-model-large-flash',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from venice' } }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
  await Promise.all([listen(hp.server, hpPort), listen(or.server, orPort), listen(abl.server, ablPort), listen(venice.server, venicePort)]);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENROUTER_API_KEY: 'test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      ABLITERATION_PORT: String(ablPort), ABLITERATION_API_KEY: 'ak_test_key',
      VENICE_PORT: String(venicePort), VENICE_API_KEY: 'venice-test-key',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  hp.state.upstreams = [candidate, { provider: 'openrouter' }];
  const failWith = async (label, status, errorBody, { hang = false } = {}) => {
    abl.state.status = status;
    abl.state.errorBody = errorBody;
    abl.state.hang = hang;
    const orBefore = or.state.calls;
    const ablBefore = abl.state.calls;
    const r = await chat(inboundPort, { model: M, messages: hi });
    assert.equal(abl.state.calls, ablBefore + 1, `${label}: the provider was tried`);
    assert.equal(or.state.calls, orBefore, `${label}: OpenRouter must not be called\n${r.text}`);
    assert.doesNotMatch(r.text.replaceAll(M, ''), /abliteration|openrouter|said the provider|req_1/i, `${label}: nothing of the upstream is relayed: ${r.text}`);
    return r;
  };

  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    // Control: served on its own tunnel, with its own key and the wire model.
    const served = await chat(inboundPort, { model: M, messages: hi, max_tokens: 9, max_completion_tokens: 7, tool_choice: 'auto' });
    assert.equal(served.status, 200, served.text);
    assert.equal(served.json.choices[0].message.content, 'from abliteration');
    assert.equal(abl.state.auth, 'Bearer ak_test_key');
    assert.equal(abl.state.lastBody.model, 'abliterated-model');
    assert.equal(abl.state.lastBody.max_completion_tokens, 7);
    assert.equal(abl.state.lastBody.max_tokens, undefined);
    assert.equal(abl.state.lastBody.tool_choice, undefined);

    // Refused before it leaves: a field the provider rejects.
    const before = abl.state.calls;
    const minP = await chat(inboundPort, { model: M, messages: hi, min_p: 0.05 });
    assert.equal(minP.status, 400);
    assert.equal(minP.json.error.message, `The request field "min_p" is not supported by the model "${M}". Remove it and retry.`);
    assert.equal(abl.state.calls, before, 'a locally refused request never leaves');

    // The platform safety filter: the caller's content. 400, no retry hint,
    // and not an incident.
    const policy = await failWith('policy 403', 403, envelope('policy_violation', 'policy_error'));
    assert.equal(policy.status, 400, policy.text);
    assert.deepEqual(policy.json, { error: {
      message: `The request was declined by the safety policy that applies to the model "${M}". Change the request and retry.`,
      type: 'invalid_request_error', code: 'direct_only_model_unsupported_request',
    } });
    assert.equal(policy.headers['retry-after'], undefined);

    // A media error the local checks did not catch is the caller's image.
    const media = await failWith('media 422', 422, envelope('media_decode_failed', 'media_error'));
    assert.equal(media.status, 400, media.text);
    assert.match(media.json.error.message, /could not read an image/);
    // None of the three is an upstream failure, but each ended an authorized
    // request: one terminal `model_rejected` report apiece, which releases the
    // balance reservation hp took at authorize (#496).
    await waitFor(() => hp.state.errors.length >= 3, `the three 400 refusals to be reported\n${logs}`);
    assert.equal(hp.state.errors.length, 3, JSON.stringify(hp.state.errors));
    assert.equal(hp.state.errors.every((e) => e.code === 'model_rejected' && e.terminal === true && e.upstream_status === 400), true, JSON.stringify(hp.state.errors));
    const rejected = hp.state.errors.length;

    // A 403 that is NOT the filter is our key: an outage, retryable, reported.
    const permission = await failWith('permission 403', 403, envelope('permission_denied', 'permission_error'));
    assert.equal(permission.status, 503, permission.text);
    assert.equal(permission.json.error.code, 'direct_only_model_unavailable');
    assert.equal(permission.headers['retry-after'], '5');

    // A 403 whose body is not an envelope, or never finishes, is also ours:
    // the read is bounded, so the caller is answered rather than left waiting.
    const html = await failWith('non-JSON 403', 403, '<html>Access denied</html>');
    assert.equal(html.status, 503, html.text);
    const startedAt = Date.now();
    const hung = await failWith('403 with a body that never ends', 403, envelope('policy_violation', 'policy_error'), { hang: true });
    assert.equal(hung.status, 503, hung.text);
    assert.ok(Date.now() - startedAt < 10_000, 'the body read is bounded in time');

    // The statuses that already say what they are keep their meaning.
    const key = await failWith('rejected key', 401, envelope('invalid_api_key', 'auth_error'));
    assert.equal(key.status, 503);
    const limited = await failWith('rate limit', 429, envelope('rate_limit_exceeded', 'rate_limit_error'));
    assert.equal(limited.status, 429);
    const drift = await failWith('unsupported parameter', 400, envelope('unsupported_parameter', 'validation_error'));
    assert.equal(drift.status, 502);

    await waitFor(() => hp.state.errors.length >= rejected + 6, `the six upstream failures to be reported\n${logs}`);
    const failures = hp.state.errors.slice(rejected);
    assert.equal(failures.every((e) => e.code === 'upstream_unreachable' && e.provider === 'abliteration' && e.terminal === true), true, JSON.stringify(failures));
    assert.equal(failures.length, 6, JSON.stringify(failures.map((e) => e.upstream_status)));
    // A forwarded request the provider refused says what about: the
    // envelope's own code, an identifier, and nothing of its message.
    const refusedParam = failures.find((e) => e.upstream_status === 400);
    assert.deepEqual([refusedParam.reason, refusedParam.upstream_code], ['UPSTREAM_REJECTED_REQUEST', 'unsupported_parameter']);
    assert.doesNotMatch(JSON.stringify(failures), /said the provider/);

    // Only the served control settled.
    assert.equal(hp.state.settles.length, 1, `only the served request settles: ${hp.state.settles.length}`);
    // The own-namespace model has no second upstream: Venice was never asked.
    assert.equal(venice.state.calls, 0, 'abliteration/* never reaches Venice');

    // ── A shared venice/ id: Abliteration AI first, Venice behind it ────────
    hp.state.upstreams = sharedCandidates;
    abl.state.hang = false;
    const shared = async (label, body = {}) => {
      const before = { or: or.state.calls, abl: abl.state.calls, venice: venice.state.calls };
      const r = await chat(inboundPort, { model: SHARED, messages: hi, ...body });
      assert.equal(or.state.calls, before.or, `${label}: OpenRouter must not be called\n${r.text}`);
      return { r, abl: abl.state.calls - before.abl, venice: venice.state.calls - before.venice };
    };
    const settlesBefore = hp.state.settles.length;

    // Abliteration AI answers: it serves, Venice is not asked.
    abl.state.status = 200;
    venice.state.status = 200;
    const direct = await shared('served direct');
    assert.equal(direct.r.status, 200, direct.r.text);
    assert.equal(direct.r.json.choices[0].message.content, 'from abliteration');
    assert.deepEqual([direct.abl, direct.venice], [1, 0]);
    assert.equal(abl.state.lastBody.model, 'abliterated-model-large-flash');

    // Abliteration AI is down, busy, or rejects our key: Venice serves, with
    // its own wire model, its own key and its own request shape.
    for (const [status, body] of [[500, envelope('x', 'internal_error')], [429, envelope('rate_limit_exceeded', 'rate_limit_error')], [401, envelope('invalid_api_key', 'auth_error')], [403, envelope('permission_denied', 'permission_error')]]) {
      abl.state.status = status;
      abl.state.errorBody = body;
      const fell = await shared(`abliteration ${status}`);
      assert.equal(fell.r.status, 200, `${status}: ${fell.r.text}`);
      assert.equal(fell.r.json.choices[0].message.content, 'from venice', String(status));
      assert.deepEqual([fell.abl, fell.venice], [1, 1], String(status));
    }
    assert.equal(venice.state.auth, 'Bearer venice-test-key');
    assert.equal(venice.state.lastBody.model, 'abliteration-abliterated-model-large-flash');
    assert.equal(venice.state.lastBody.venice_parameters.include_venice_system_prompt, false);

    // Web search: Abliteration AI runs it, asked in its own form, and the
    // searches it reports are what the settle carries.
    abl.state.status = 200;
    abl.state.okBody = {
      id: 'chatcmpl-2', object: 'chat.completion', model: 'abliterated-model-large-flash',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'searched by abliteration' } }],
      usage: { prompt_tokens: 900, completion_tokens: 5, total_tokens: 905, server_tool_use: { web_search_requests: 3 } },
    };
    const searching = await shared('web search', { plugins: [{ id: 'web', max_results: 5 }] });
    assert.equal(searching.r.status, 200, searching.r.text);
    assert.equal(searching.r.json.choices[0].message.content, 'searched by abliteration');
    assert.deepEqual([searching.abl, searching.venice], [1, 0]);
    assert.deepEqual(abl.state.lastBody.web_search_options, {});
    assert.equal(abl.state.lastBody.plugins, undefined);
    abl.state.okBody = undefined;

    // Abliteration AI down on a searching turn: Venice searches instead.
    abl.state.status = 500;
    abl.state.errorBody = envelope('x', 'internal_error');
    const searchingFallback = await shared('web search, via Venice', { plugins: [{ id: 'web' }] });
    assert.equal(searchingFallback.r.status, 200, searchingFallback.r.text);
    assert.equal(searchingFallback.r.json.choices[0].message.content, 'from venice');
    assert.deepEqual([searchingFallback.abl, searchingFallback.venice], [1, 1]);
    assert.equal(venice.state.lastBody.venice_parameters.enable_web_search, 'on');
    assert.equal(venice.state.lastBody.web_search_options, undefined);
    abl.state.status = 200;

    // What the MODEL refuses is refused on both routes: Venice only passes the
    // request on, so asking it would return the same rejection as an upstream
    // error. Neither upstream is called and the caller reads which field.
    const minPShared = await shared('min_p', { min_p: 0.05 });
    assert.equal(minPShared.r.status, 400, minPShared.r.text);
    assert.equal(minPShared.r.json.error.message, `The request field "min_p" is not supported by the model "${SHARED}". Remove it and retry.`);
    assert.deepEqual([minPShared.abl, minPShared.venice], [0, 0]);
    // The report says why, and which field: nothing of the request itself.
    const minPReport = await waitFor(() => hp.state.errors.findLast((e) => e.code === 'model_rejected' && e.field === 'min_p'), `the min_p refusal report\n${logs}`);
    assert.deepEqual([minPReport.reason, minPReport.field, minPReport.terminal], ['UNMAPPABLE_FIELD', 'min_p', true]);

    // OpenRouter routing preferences mean nothing with one route: served.
    const preferring = await shared('provider preferences', { provider: { sort: 'price', allow_fallbacks: false, order: ['deepinfra'] } });
    assert.equal(preferring.r.status, 200, preferring.r.text);
    assert.deepEqual([preferring.abl, preferring.venice], [1, 0]);
    assert.equal(abl.state.lastBody.provider, undefined);
    // A constraint this route cannot promise is refused, naming the member.
    const capped = await shared('provider.max_price', { provider: { sort: 'price', max_price: { prompt: 1 } } });
    assert.equal(capped.r.status, 400, capped.r.text);
    assert.equal(capped.r.json.error.message, `The request field "provider.max_price" is not supported by the model "${SHARED}". Remove it and retry.`);
    assert.deepEqual([capped.abl, capped.venice], [0, 0]);
    const cappedReport = await waitFor(() => hp.state.errors.findLast((e) => e.field === 'provider.max_price'), `the max_price refusal report\n${logs}`);
    assert.equal(cappedReport.reason, 'UNSUPPORTED_FIELD');

    // And what is merely a shape the model rejects is fixed on the Venice
    // route too: Abliteration AI down, a tool_choice with no tools.
    abl.state.status = 500;
    abl.state.errorBody = envelope('x', 'internal_error');
    const shaped = await shared('tool_choice with no tools, via Venice', { tool_choice: 'auto', max_tokens: 9, max_completion_tokens: 7 });
    assert.equal(shaped.r.status, 200, shaped.r.text);
    assert.equal(shaped.r.json.choices[0].message.content, 'from venice');
    assert.equal(venice.state.lastBody.tool_choice, undefined);
    assert.equal(venice.state.lastBody.max_tokens, undefined);
    assert.equal(venice.state.lastBody.max_completion_tokens, 7);

    // The safety filter refused the content: NOT sent to Venice to get around
    // it. 400 naming the policy, exactly as for the single-upstream model.
    abl.state.status = 403;
    abl.state.errorBody = envelope('policy_violation', 'policy_error');
    const refused = await shared('policy 403');
    assert.equal(refused.r.status, 400, refused.r.text);
    assert.equal(refused.r.json.error.message,
      `The request was declined by the safety policy that applies to the model "${SHARED}". Change the request and retry.`);
    assert.deepEqual([refused.abl, refused.venice], [1, 0], 'refused content never reaches the second upstream');

    // Both fail: the enclave answers, and the more retryable outcome wins.
    abl.state.status = 500;
    abl.state.errorBody = envelope('x', 'internal_error');
    venice.state.status = 429;
    const bothDown = await shared('both fail');
    assert.equal(bothDown.r.status, 503, bothDown.r.text);
    assert.equal(bothDown.r.json.error.code, 'direct_only_model_unavailable');
    assert.deepEqual([bothDown.abl, bothDown.venice], [1, 1]);
    assert.doesNotMatch(bothDown.r.text.replaceAll(SHARED, ''), /abliteration|venice|openrouter/i, bothDown.r.text);

    // A client still sending the OLD id is served the same way: Abliteration
    // AI first (the venice/ family alone would have refused that host), Venice
    // when it fails, and a refusal that echoes the id the caller sent.
    abl.state.status = 200;
    venice.state.status = 200;
    const legacyBefore = { abl: abl.state.calls, venice: venice.state.calls, or: or.state.calls };
    const legacyDirect = await chat(inboundPort, { model: SHARED_LEGACY, messages: hi });
    assert.equal(legacyDirect.status, 200, legacyDirect.text);
    assert.equal(legacyDirect.json.choices[0].message.content, 'from abliteration');
    abl.state.status = 500;
    abl.state.errorBody = envelope('x', 'internal_error');
    const legacyFell = await chat(inboundPort, { model: SHARED_LEGACY, messages: hi });
    assert.equal(legacyFell.status, 200, legacyFell.text);
    assert.equal(legacyFell.json.choices[0].message.content, 'from venice');
    venice.state.status = 500;
    const legacyDown = await chat(inboundPort, { model: SHARED_LEGACY, messages: hi });
    assert.equal(legacyDown.status, 503, legacyDown.text);
    assert.match(legacyDown.json.error.message, new RegExp(`"${SHARED_LEGACY}"`));
    assert.deepEqual(
      [abl.state.calls - legacyBefore.abl, venice.state.calls - legacyBefore.venice, or.state.calls - legacyBefore.or],
      [3, 2, 0],
    );

    // Served turns settle under whoever served them; refusals settle nothing.
    await waitFor(() => hp.state.settles.length >= settlesBefore + 11, `the eleven served shared turns to settle\n${logs}`);
    const sharedSettles = hp.state.settles.slice(settlesBefore);
    assert.equal(sharedSettles.length, 11, JSON.stringify(sharedSettles.map((x) => x.provider)));
    assert.deepEqual(
      sharedSettles.map((x) => x.provider),
      ['abliteration', 'venice', 'venice', 'venice', 'venice', 'abliteration', 'venice', 'abliteration', 'venice', 'abliteration', 'venice'],
    );
    // An Abliteration AI settle always says how many searches ran: the three
    // the provider reported on the searching turn, none on a plain one.
    assert.deepEqual(
      sharedSettles.filter((x) => x.provider === 'abliteration').map((x) => x.web_search_calls),
      [0, 3, 0, 0],
    );

    // ── The client leaves while the answer is still coming ──────────────────
    // Abliteration AI bills the whole request once it has accepted it
    // (measured 2026-11-25), so the enclave reads the answer to its end and
    // settles what the provider reports: the tokens and the searches.
    const searched = {
      id: 'chatcmpl-3', object: 'chat.completion', model: 'abliterated-model-large-flash',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'first rest' } }],
      usage: { prompt_tokens: 7000, completion_tokens: 1200, total_tokens: 8200, server_tool_use: { web_search_requests: 2 } },
    };
    abl.state.status = 200;
    venice.state.status = 200;
    abl.state.okBody = searched;
    abl.state.slow = 600;
    for (const [label, stream, how] of [
      ['a stream left at its first chunk', true, {}],
      ['a non-streaming request left before its answer', false, { afterMs: 150 }],
    ]) {
      const before = { settles: hp.state.settles.length, finished: abl.state.finished, cancelled: abl.state.cancelled, venice: venice.state.calls };
      await abandonedChat(inboundPort, { model: SHARED, messages: hi, stream, plugins: [{ id: 'web' }] }, how);
      await waitFor(() => hp.state.settles.length > before.settles, `${label}: the settle\n${logs}`);
      const settle = hp.state.settles.at(-1);
      assert.equal(abl.state.finished, before.finished + 1, `${label}: the answer was read to its end`);
      assert.equal(abl.state.cancelled, before.cancelled, `${label}: the upstream was not cancelled`);
      assert.equal(venice.state.calls, before.venice, `${label}: no second upstream for a client that left`);
      assert.equal(settle.provider, 'abliteration', label);
      assert.deepEqual(
        [settle.input_tokens, settle.output_tokens, settle.usage_source, settle.web_search_calls],
        [7000, 1200, 'upstream', 2],
        `${label}: ${JSON.stringify(settle)}`,
      );
    }
    assert.equal(hp.state.errors.filter((e) => e.code === 'client_abort').length >= 1, true, 'the aborts are reported');

    // ── /v1/messages: Abliteration AI first here too ───────────────────────
    // Until this, a Messages request for these models never tried it
    // (`endpoint_not_served_direct`) and was served by Venice.
    abl.state.slow = 0;
    abl.state.okBody = {
      id: 'chatcmpl-4', object: 'chat.completion', model: 'abliterated-model-large-flash',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from abliteration' } }],
      usage: { prompt_tokens: 40, completion_tokens: 6, total_tokens: 46 },
    };
    const anthropic = { model: SHARED, max_tokens: 32, system: 'Be brief.', thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [{ role: 'user', content: 'hi' }] };
    let counts = { abl: abl.state.calls, venice: venice.state.calls, or: or.state.calls, settles: hp.state.settles.length };
    const viaMessages = await messagesCall(inboundPort, anthropic);
    assert.equal(viaMessages.status, 200, viaMessages.text);
    // Anthropic's grammar back, under the public id, from the chat answer.
    assert.equal(viaMessages.json.type, 'message');
    assert.equal(viaMessages.json.model, SHARED);
    assert.equal(viaMessages.json.content.find((b) => b.type === 'text').text, 'from abliteration');
    assert.deepEqual([abl.state.calls - counts.abl, venice.state.calls - counts.venice, or.state.calls - counts.or], [1, 0, 0]);
    // The chat wire went out: the provider's model id, the system prompt as a message, no `thinking`.
    assert.equal(abl.state.lastBody.model, 'abliterated-model-large-flash');
    assert.equal(abl.state.lastBody.messages[0].role, 'system');
    assert.deepEqual(abl.state.lastBody.thinking, { type: 'enabled' });
    await waitFor(() => hp.state.settles.length > counts.settles, `the Messages settle\n${logs}`);
    assert.equal(hp.state.settles.at(-1).direct_provider, 'abliteration');

    // Its safety filter refuses the content: answered, and NOT sent to Venice.
    abl.state.status = 403;
    abl.state.errorBody = envelope('policy_violation', 'policy_error');
    counts = { abl: abl.state.calls, venice: venice.state.calls, or: or.state.calls };
    const refusedMessages = await messagesCall(inboundPort, anthropic);
    assert.equal(refusedMessages.status, 400, refusedMessages.text);
    assert.match(refusedMessages.json.error.message, /declined by the safety policy/);
    assert.deepEqual([abl.state.calls - counts.abl, venice.state.calls - counts.venice, or.state.calls - counts.or], [1, 0, 0], 'refused content never reaches the second upstream');

    // Down: Venice serves the Messages request, as before.
    abl.state.status = 500;
    abl.state.errorBody = envelope('x', 'internal_error');
    counts = { abl: abl.state.calls, venice: venice.state.calls, settles: hp.state.settles.length };
    const fellMessages = await messagesCall(inboundPort, anthropic);
    assert.equal(fellMessages.status, 200, fellMessages.text);
    assert.equal(fellMessages.json.content.find((b) => b.type === 'text').text, 'from venice');
    assert.deepEqual([abl.state.calls - counts.abl, venice.state.calls - counts.venice], [1, 1]);
    // Its settle is sent after the answer: wait for it, so the next case
    // counts its own settle and not this one arriving late.
    await waitFor(() => hp.state.settles.length > counts.settles, `the fallback Messages settle\n${logs}`);

    // A client that leaves a Messages stream: read to its end and settled on
    // the provider's usage, as on the chat endpoint.
    abl.state.status = 200;
    abl.state.slow = 600;
    counts = { settles: hp.state.settles.length, finished: abl.state.finished, cancelled: abl.state.cancelled };
    await messagesCall(inboundPort, { ...anthropic, stream: true }, { abandon: true });
    await waitFor(() => hp.state.settles.length > counts.settles, `the abandoned Messages settle\n${logs}`);
    assert.equal(hp.state.settles.at(-1).direct_provider, 'abliteration');
    assert.equal(abl.state.finished, counts.finished + 1, 'the answer was read to its end');
    assert.equal(abl.state.cancelled, counts.cancelled, 'the upstream was not cancelled');
    assert.deepEqual([hp.state.settles.at(-1).input_tokens, hp.state.settles.at(-1).output_tokens, hp.state.settles.at(-1).usage_source], [40, 6, 'upstream']);

    // Every other upstream is still cancelled when the client leaves: Venice
    // here, serving the same id because Abliteration AI is down.
    abl.state.slow = 0;
    abl.state.okBody = undefined;
    abl.state.status = 500;
    abl.state.errorBody = envelope('x', 'internal_error');
    venice.state.slow = 600;
    const veniceBefore = { cancelled: venice.state.cancelled, finished: venice.state.finished };
    await abandonedChat(inboundPort, { model: SHARED, messages: hi, stream: true });
    await waitFor(() => venice.state.cancelled > veniceBefore.cancelled, `Venice to see the cancel\n${logs}`);
    assert.equal(venice.state.finished, veniceBefore.finished, 'a cancelled Venice answer is not read to its end');
  } finally {
    child.kill('SIGKILL');
    for (const s of [hp.server, or.server, abl.server, venice.server]) s.closeAllConnections?.();
    await Promise.all([hp.server, or.server, abl.server, venice.server].map((s) => new Promise((r) => s.close(r))));
    rmSync(dir, { recursive: true, force: true });
  }
});
