// An upstream 4xx is passed through to the client AND settled — so the settle
// is the only thing that tells hp what happened, and `trace.stream_end` is the
// only field in it that names an outcome (hp services/telemetry/enclave.ts,
// `classifyOutcome`, switches on nothing else).
//
// It used to say `clean`. The 404 body streams to completion like any other,
// so `src.on('end')` named the outcome and the early `finalize` — an
// in-enclave counter that never crosses the settle — did not. hp therefore
// filed a request OpenRouter had REFUSED as a successful one. Proved live
// 2026-09-23 against a real OpenRouter 404: the error report carried
// `upstream_error_status` + `upstream_status: 404` while the settle for the
// same request said the stream ended cleanly.
//
// This drives the real server against a fake hp and a fake OpenRouter and
// asserts what hp RECEIVES, because that is the contract — the counter, the
// log line and the error report were all already correct while the one field
// hp reads was wrong. The 200 case runs in the same test as the control: it is
// what stops the fix from being "call everything an error".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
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

/** Fake horse-power on the settle tunnel: authorizes everything, records the rest. */
function fakeHp({ key, cert }) {
  const settles = [];
  const errors = [];
  const order = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const body = await readJson(req);
    if (req.url === '/enclave/authorize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        authorized: true, credit_id: 'credit-under-test', api_key_id: null,
        resolved_model: body.model, is_free: false, upstreams: [],
      }));
    }
    // `order` is the sequence hp received them in, with the time: a report
    // must never arrive after the settle of the request it is about.
    if (req.url === '/enclave/settle') { settles.push(body); order.push({ kind: 'settle', id: body.request_id, at: Date.now() }); res.writeHead(200); return res.end('{}'); }
    if (req.url === '/enclave/error') { errors.push(body); order.push({ kind: 'report', id: body.trace?.client_request_id, at: Date.now() }); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
  return { server, settles, errors, order };
}

/** Fake OpenRouter: answers with whatever status the current request asks for. */
function fakeOpenRouter({ key, cert }) {
  let status = 200;
  // When set, the error body to answer with instead of the default refusal.
  let errorBody = null;
  // When set, answers the next requests itself (a body that stalls, one that is too large).
  let handler = null;
  const server = https.createServer({ key, cert }, async (req, res) => {
    await readJson(req);
    if (handler) return handler(res);
    res.writeHead(status, { 'content-type': 'application/json' });
    if (status >= 400 && errorBody) return res.end(JSON.stringify(errorBody));
    res.end(JSON.stringify(
      status >= 400
        // What a real OpenRouter refusal carries (observed 2026-09-30): its id
        // for PayPerQ's organisation (synthetic here), the provider behind the
        // model, its own name. None of it may reach the client.
        ? { error: { message: 'This model is unavailable for free on OpenRouter.', code: status,
                     metadata: { provider_name: 'OpenAI', raw: 'no free endpoints' } },
            user_id: 'org_test00000000000000000000' }
        : { id: 'gen-1', object: 'chat.completion', model: 'openai/gpt-4.1-mini',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
    ));
  });
  return { server, setStatus: (s, body = null) => { status = s; errorBody = body; handler = null; }, setHandler: (h) => { handler = h; } };
}

function chat(port, requestId) {
  const payload = JSON.stringify({ model: 'openai/gpt-4.1-mini', stream: false, messages: [{ role: 'user', content: 'hi' }] });
  return new Promise((resolve, reject) => {
    const r = https.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', rejectUnauthorized: false, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        'x-credit-id': '00000000-0000-4000-8000-000000000001',
        'x-query-source': 'api', 'x-request-id': requestId,
      },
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

test('an upstream 4xx settles as upstream_error, a 2xx as clean', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'upstream-error-outcome-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  // One certificate for both fakes and for the enclave's own inbound listener:
  // every hostname involved is addressed as `localhost` here.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const { readFileSync } = await import('node:fs');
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
      // The fakes present the throwaway certificate; the enclave validates
      // both tunnels for real, so it has to trust it.
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });

  try {
    await waitFor(() => /listening \(TLS\)/.test(logs) || /worker \d listening/.test(logs), `the server to listen\n${logs}`);

    or.setStatus(404);
    const refused = await chat(inboundPort, 'req-4xx');
    assert.equal(refused.status, 404, 'the upstream status is passed through');
    // The status is the upstream's; the body is not. See upstreamErrorBody.mjs.
    assert.equal(refused.body.includes('org_'), false, `the OpenRouter organisation id must not reach the client: ${refused.body}`);
    assert.equal(/openrouter/i.test(refused.body), false, `the upstream must not be named: ${refused.body}`);
    assert.deepEqual(JSON.parse(refused.body), {
      error: { message: 'This model is unavailable for free on AI Provider.', code: 404, metadata: { raw: 'no free endpoints' } },
    }, 'the message, code and raw diagnostic are kept for the client');
    const failed = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-4xx'), `the 4xx settle\n${logs}`);
    assert.equal(
      failed.trace?.stream_end, 'upstream_error',
      'a refused request must not reach hp as a clean one — hp files `clean` as status ok',
    );
    // Correlated through the TRACE, not the top-level `request_id`: that field
    // carries only ids this enclave minted (errorReport.mjs:142), so a client's
    // own `x-request-id` reaches hp as `trace.client_request_id` and nowhere
    // else. Anything downstream that joins a report to a settle has to key on
    // the same field.
    const report = await waitFor(
      () => hp.errors.find((e) => e.trace?.client_request_id === 'req-4xx'),
      `the 4xx error report\n${logs}`,
    );
    assert.equal(report.code, 'upstream_error_status');
    assert.equal(report.upstream_status, 404, 'the settle and the report must agree about the same request');

    // The provider refusing OUR account (an unpaid bill). Its 402 must never
    // reach the client: from this API a 402 is the caller's own balance. The
    // client gets a retryable 503 that says so; hp gets the real status and
    // the reason it alerts on.
    or.setStatus(402, { error: { message: 'Insufficient credits. Add more at https://openrouter.ai/credits', code: 402 },
                        user_id: 'org_test00000000000000000000' });
    const unpaid = await chat(inboundPort, 'req-402');
    assert.equal(unpaid.status, 503, `a provider 402 is served as 503: ${unpaid.body}`);
    assert.equal(unpaid.headers['content-type'], 'application/json');
    const unpaidBody = JSON.parse(unpaid.body);
    assert.equal(unpaidBody.error.code, 'provider_account_error');
    assert.match(unpaidBody.error.message, /not a problem with your account or your balance/);
    assert.equal(/Insufficient credits|org_|402/.test(unpaid.body), false, `nothing of the provider's answer: ${unpaid.body}`);
    const unpaidSettle = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-402'), `the 402 settle\n${logs}`);
    assert.equal(unpaidSettle.trace?.stream_end, 'upstream_error');
    assert.equal(unpaidSettle.failure_code, 'upstream_error_status');
    assert.equal(unpaidSettle.failure_status, 402, 'hp still learns the status the provider sent');
    const unpaidReports = hp.errors.filter((e) => e.trace?.client_request_id === 'req-402');
    assert.equal(unpaidReports.length, 1, 'a 402 is known from the status: one report');
    assert.equal(unpaidReports[0].upstream_status, 402);
    assert.equal(unpaidReports[0].reason, 'PROVIDER_ACCOUNT');

    // A 403 whose body names billing (OpenRouter's key spend cap) is the same
    // thing, known only once the body is read: same 503, and a second report
    // carries the reason.
    or.setStatus(403, { error: { message: 'Key limit exceeded. Manage it at https://openrouter.ai/settings/keys', code: 403 } });
    const capped = await chat(inboundPort, 'req-403-cap');
    assert.equal(capped.status, 503, `a billing-marked 403 is served as 503: ${capped.body}`);
    assert.equal(JSON.parse(capped.body).error.code, 'provider_account_error');
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-403-cap'), `the capped settle\n${logs}`);
    const cappedReports = await waitFor(() => {
      const all = hp.errors.filter((e) => e.trace?.client_request_id === 'req-403-cap');
      return all.length === 2 ? all : null;
    }, `both capped reports\n${logs}`);
    assert.deepEqual(cappedReports.map((r) => [r.upstream_status, r.reason]), [[403, undefined], [403, 'PROVIDER_ACCOUNT']]);

    // An ordinary 403 (moderation) is about the request: passed through.
    or.setStatus(403, { error: { message: 'Input flagged by moderation', code: 403 } });
    const moderated = await chat(inboundPort, 'req-403-mod');
    assert.equal(moderated.status, 403, 'a 403 that does not name billing keeps the upstream status');
    assert.match(moderated.body, /Input flagged by moderation/);
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-403-mod'), `the moderated settle\n${logs}`);
    assert.equal(hp.errors.some((e) => e.trace?.client_request_id === 'req-403-mod' && e.reason), false);

    // A 400 about the request's shape. The caller reads the upstream's own
    // words, as before; hp is told what the error was ABOUT, as identifiers
    // (upstreamErrorReason.mjs): the provider's code and type and the field
    // it named, read out of the envelope OpenRouter wraps in `metadata.raw`.
    // The message quotes the request, and none of it may reach hp.
    or.setStatus(400, { error: { message: 'Provider returned error', code: 400, metadata: { provider_name: 'Azure',
      raw: JSON.stringify({ error: { message: "Invalid value: 'my secret plan'. Reasoning cannot be disabled for this model.",
        type: 'invalid_request_error', param: 'reasoning.effort', code: 'unsupported_value' } }) } } });
    const badShape = await chat(inboundPort, 'req-400-shape');
    assert.equal(badShape.status, 400);
    assert.match(badShape.body, /my secret plan/, 'the caller still gets the provider diagnostic');
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-400-shape'), `the 400 settle\n${logs}`);
    const shapeReports = hp.errors.filter((e) => e.trace?.client_request_id === 'req-400-shape');
    assert.equal(shapeReports.length, 1, 'still one report, sent before the settle');
    assert.equal(shapeReports[0].code, 'upstream_error_status');
    assert.equal(shapeReports[0].upstream_status, 400);
    assert.equal(shapeReports[0].terminal, false);
    assert.equal(shapeReports[0].upstream_code, 'unsupported_value');
    assert.equal(shapeReports[0].upstream_type, 'invalid_request_error');
    assert.equal(shapeReports[0].upstream_param, 'reasoning.effort');
    assert.equal(shapeReports[0].trace?.stream_end, undefined, 'the report trace is the one built before the outcome was written');
    assert.equal(/secret|Invalid value|cannot be disabled|Azure/.test(JSON.stringify(shapeReports[0])), false, 'no message text and no provider name in the report');

    // A param that runs into a name the caller chose is cut at that name.
    or.setStatus(400, { error: { message: 'bad schema', type: 'invalid_request_error', code: 'invalid_function_parameters',
      param: 'tools[0].function.parameters.properties.patient_ssn' } });
    await chat(inboundPort, 'req-400-param');
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-400-param'), `the param settle\n${logs}`);
    const paramReport = hp.errors.find((e) => e.trace?.client_request_id === 'req-400-param');
    assert.equal(paramReport.upstream_code, 'invalid_function_parameters');
    assert.equal(paramReport.upstream_param, 'tools.function.parameters.properties._other');
    assert.equal(JSON.stringify(paramReport).includes('patient_ssn'), false);

    // A lab's policy code relayed by this upstream is not put on the report:
    // hp counts that code on this report toward the account's lab refusals,
    // and only a refusal read off a direct attempt has ever been counted.
    or.setStatus(400, { error: { message: 'Provider returned error', code: 400, metadata: {
      raw: JSON.stringify({ error: { message: 'flagged', type: 'invalid_request_error', code: 'cyber_policy' } }) } } });
    await chat(inboundPort, 'req-400-lab');
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-400-lab'), `the lab settle\n${logs}`);
    const labReport = hp.errors.find((e) => e.trace?.client_request_id === 'req-400-lab');
    assert.equal('upstream_code' in labReport, false);
    assert.equal(labReport.upstream_type, 'invalid_request_error');

    // The error body does not arrive: the report does not wait for it past
    // REASON_BODY_WAIT_MS (2 s). It goes out without a reason, once, while the
    // body is still outstanding, and the settle still follows it.
    const STALL_MS = 3500;
    const envelope = JSON.stringify({ error: { message: 'late', type: 'invalid_request_error', code: 'unsupported_value', param: 'max_tokens' } });
    let headersAt = 0;
    or.setHandler((res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.flushHeaders();
      headersAt = Date.now();
      setTimeout(() => res.end(envelope), STALL_MS);
    });
    const stalledAnswer = chat(inboundPort, 'req-400-stall');
    const stalledReport = await waitFor(() => hp.errors.find((e) => e.trace?.client_request_id === 'req-400-stall'), `the stalled report\n${logs}`);
    const reportedAfter = hp.order.find((o) => o.kind === 'report' && o.id === 'req-400-stall').at - headersAt;
    assert.ok(reportedAfter >= 1900 && reportedAfter < STALL_MS, `reported at the 2 s bound, before the body ended (${reportedAfter} ms)`);
    assert.equal(hp.settles.some((s) => s.request_id === 'req-400-stall'), false, 'not settled yet: the body is still outstanding');
    assert.equal(stalledReport.code, 'upstream_error_status');
    assert.equal(stalledReport.upstream_status, 400);
    assert.equal('upstream_code' in stalledReport || 'upstream_type' in stalledReport || 'upstream_param' in stalledReport, false, 'no reason: the body had not been read');
    const stalled = await stalledAnswer;
    assert.equal(stalled.status, 400);
    assert.match(stalled.body, /late/, 'the caller still gets the body when it does arrive');
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-400-stall'), `the stalled settle\n${logs}`);
    assert.equal(hp.errors.filter((e) => e.trace?.client_request_id === 'req-400-stall').length, 1, 'the body arriving late does not send a second report');

    // An error body too large to be one never reaches the reason read. Its
    // report must still precede its settle, not trail it by the 2 s timer.
    or.setHandler((res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'x'.repeat(300 * 1024), code: 'unsupported_value' } }));
    });
    const huge = await chat(inboundPort, 'req-400-huge');
    assert.equal(huge.status, 400);
    assert.deepEqual(JSON.parse(huge.body), { error: { message: 'upstream error', code: 400 } });
    await waitFor(() => hp.settles.find((s) => s.request_id === 'req-400-huge'), `the oversized settle\n${logs}`);
    const hugeOrder = hp.order.filter((o) => o.id === 'req-400-huge').map((o) => o.kind);
    assert.deepEqual(hugeOrder, ['report', 'settle'], 'the report is sent before the settle, not after it');
    const hugeReport = hp.errors.find((e) => e.trace?.client_request_id === 'req-400-huge');
    assert.equal('upstream_code' in hugeReport, false, 'an oversized body is not parsed for a reason');

    // Every passed-through error above: its report reached hp before its settle.
    for (const id of ['req-4xx', 'req-402', 'req-403-mod', 'req-400-shape', 'req-400-param', 'req-400-lab', 'req-400-stall']) {
      const kinds = hp.order.filter((o) => o.id === id).map((o) => o.kind);
      assert.equal(kinds[0], 'report', `${id}: ${kinds.join(',')}`);
      assert.equal(kinds.at(-1), 'settle', `${id}: ${kinds.join(',')}`);
    }

    // A body that is not an error envelope: reported as before, without a reason.
    or.setStatus(404);
    const plain = hp.errors.find((e) => e.trace?.client_request_id === 'req-4xx');
    assert.equal('upstream_code' in plain || 'upstream_type' in plain || 'upstream_param' in plain, false);

    or.setStatus(200);
    const ok = await chat(inboundPort, 'req-2xx');
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).choices[0].message.content, 'ok', 'a served body is untouched');
    const served = await waitFor(() => hp.settles.find((s) => s.request_id === 'req-2xx'), `the 2xx settle\n${logs}`);
    assert.equal(served.trace?.stream_end, 'clean', 'a served request is still clean');
    assert.equal(
      hp.errors.some((e) => e.trace?.client_request_id === 'req-2xx'), false,
      'a served request reports no error',
    );
  } finally {
    child.kill('SIGKILL');
    hp.server.closeAllConnections?.(); or.server.closeAllConnections?.();
    await Promise.all([new Promise((r) => hp.server.close(r)), new Promise((r) => or.server.close(r))]);
    rmSync(dir, { recursive: true, force: true });
  }
});
