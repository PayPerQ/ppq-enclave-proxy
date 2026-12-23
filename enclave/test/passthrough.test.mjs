import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import {
  canAnnounceTrailers,
  canonicalPath,
  createPassthrough,
  enclaveClientIpMac,
  failureReason,
  handshakeHeaders,
  hasNoBody,
  CONNECT_TIMEOUT_MS,
  ENCLAVE_ROUTES,
  isEnclaveRoute,
  isEnclaveRouteNearMiss,
  isOriginForm,
  outboundHeaders,
  responseHeaders,
  rewritePath,
  routeDecision,
} from '../src/passthrough.mjs';
import { upgradeDecision } from '../src/transcribe.mjs';
import { refusalResponse } from '../src/wsFrames.mjs';

// The proxy is exercised over plain HTTP against an in-process fake
// horse-power. Everything that matters — the per-request path decision, byte
// transparency, streaming, trailers, upgrades, failure shape — is independent
// of the TLS wrapping the real tunnel adds.

const servers = [];
after(async () => {
  // Node's default agent keeps connections alive, and server.close() waits
  // for them; drop them first or the runner never exits.
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});

function listen(server) {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/** A fake horse-power that records what it received and answers per path. */
async function fakeHp() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const path = req.url.split('?')[0];
      if (path === '/echo') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-hp-custom': 'yes',
          'access-control-allow-origin': '*',
          'set-cookie': ['a=1', 'b=2'],
        });
        return res.end(JSON.stringify({ method: req.method, url: req.url, bytes: body.length, text: body.toString('utf8') }));
      }
      if (path === '/health') return res.end('hp-health');
      if (path === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => res.write('data: two\n\n'), 60);
        setTimeout(() => res.end('data: [DONE]\n\n'), 120);
        return;
      }
      if (path === '/trailers') {
        res.writeHead(200, { 'content-type': 'text/plain', trailer: 'x-usage' });
        res.write('body');
        res.addTrailers({ 'x-usage': 'prompt=1' });
        return res.end();
      }
      if (path === '/status') {
        res.writeHead(418, { 'content-type': 'application/json' });
        return res.end('{"error":"teapot"}');
      }
      res.writeHead(404);
      res.end('hp-404');
    });
  });
  server.on('upgrade', (req, socket, head) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, upgrade: true });
    if (req.url === '/ws/deny') {
      socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 6\r\n\r\ndenied');
      return;
    }
    if (req.url === '/ws/accept-hop') {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade, x-internal-hop\r\nX-Internal-Hop: gone\r\nKeep-Alive: timeout=5\r\nX-Hp-Ws: 1\r\n\r\n',
      );
      socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
      socket.on('end', () => socket.destroy());
      return;
    }
    if (req.url === '/ws/deny-slow') {
      // Head now, body later: longer than the proxy's connect timeout in the test.
      socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 6\r\n\r\n');
      setTimeout(() => socket.end('denied'), 150);
      return;
    }
    if (req.url === '/ws/deny-hop') {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nContent-Length: 6\r\nTrailer: x-usage\r\nTE: trailers\r\nKeep-Alive: timeout=5\r\nProxy-Authenticate: Basic\r\nConnection: x-internal-hop\r\nX-Internal-Hop: gone\r\nX-Hp-Note: kept\r\n\r\ndenied',
      );
      return;
    }
    if (req.url === '/ws/deny-chunked') {
      // The shape Express produces for a JSON 4xx on an upgrade: chunked.
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nX-Hp-Note: kept\r\n\r\n' +
          '8\r\n{"a":1}\n\r\n0\r\n\r\n',
      );
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Hp-Ws: 1\r\n\r\n');
    if (head.length) socket.write(Buffer.concat([Buffer.from('echo:'), head]));
    socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
    // http.Server hands over half-open-capable sockets; a real WebSocket
    // server closes on the peer's FIN, so the fake does too.
    socket.on('end', () => socket.destroy());
  });
  const port = await listen(server);
  return { port, seen };
}

/** The enclave side: an HTTP server whose router runs server.mjs's decision. */
async function enclaveFront(passthrough) {
  const server = http.createServer((req, res) => {
    const decision = routeDecision(req.method, req.url);
    if (decision === 'proxy') return passthrough.handle(req, res);
    if (decision === 'refuse') {
      res.writeHead(404, { 'content-type': 'application/json', 'x-served-by': 'enclave' });
      return res.end('{"error":{"message":"Not found","code":404}}');
    }
    if (decision === 'bad-target') {
      res.writeHead(400, { 'content-type': 'application/json', 'x-served-by': 'enclave' });
      return res.end('{"error":{"message":"Bad request","code":400}}');
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-served-by': 'enclave' });
    res.end('{"enclave":true}');
  });
  // server.mjs's handleUpgrade, with `/ws/transcribe` off (its own suite has it on).
  server.on('upgrade', (req, socket, head) => {
    const decision = upgradeDecision(req.method, req.url, false);
    if (decision === 'bad-target') return socket.end(refusalResponse(400, 'Bad Request'));
    if (decision !== 'proxy') return socket.end(refusalResponse(404, 'Not Found'));
    return passthrough.upgrade(req, socket, head);
  });
  return listen(server);
}

/** Poll `pred` until true or `ms` elapse; the failure names the condition. */
async function waitFor(pred, what, ms = 3000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function request(port, { method = 'GET', path = '/', headers = {}, body, agent = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent }, (res) => {
      const chunks = [];
      const arrivals = [];
      res.on('data', (c) => {
        chunks.push(c);
        arrivals.push(Date.now());
      });
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          trailers: res.trailers,
          body: Buffer.concat(chunks).toString('utf8'),
          arrivals,
        }),
      );
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('the routing table: only the enclave routes stay, any method on anything else is proxied', () => {
  assert.equal(isEnclaveRoute('POST', '/v1/chat/completions'), true);
  assert.equal(isEnclaveRoute('POST', '/chat/completions?x=1'), true);
  assert.equal(isEnclaveRoute('OPTIONS', '/v1/chat/completions'), true);
  assert.equal(isEnclaveRoute('GET', '/health'), true);
  assert.equal(isEnclaveRoute('GET', '/attestation?nonce=ab'), true);
  assert.equal(isEnclaveRoute('POST', '/acme/csr'), true);
  // Decisions (decisions.mjs) is served in-enclave on all three of its paths.
  assert.equal(isEnclaveRoute('POST', '/v1/decisions'), true);
  assert.equal(isEnclaveRoute('POST', '/decisions'), true);
  assert.equal(isEnclaveRoute('POST', '/v1/systemone'), true);
  assert.equal(isEnclaveRoute('OPTIONS', '/v1/decisions'), true);
  assert.equal(isEnclaveRoute('GET', '/v1/decisions'), false);
  // The decisions catalog listing stays horse-power's.
  assert.equal(isEnclaveRoute('GET', '/v1/decisions/models'), false);
  // Tinfoil private/* (#210): the client-sealed relay and the two helper
  // routes the SDK fetches are served here...
  assert.equal(isEnclaveRoute('POST', '/private/v1/chat/completions'), true);
  assert.equal(isEnclaveRoute('POST', '/private/chat/completions'), true);
  assert.equal(isEnclaveRoute('OPTIONS', '/private/v1/chat/completions'), true);
  assert.equal(isEnclaveRoute('GET', '/private/attestation'), true);
  assert.equal(isEnclaveRoute('POST', '/private/attestation'), true);
  assert.equal(isEnclaveRoute('GET', '/private/.well-known/hpke-keys'), true);
  assert.equal(isEnclaveRoute('GET', '/private/.well-known/tinfoil-attestation'), true);
  assert.equal(isEnclaveRoute('POST', '/private/.well-known/tinfoil-attestation'), false);
  // ...while document conversion and the legacy aliases keep going to horse-power.
  assert.equal(isEnclaveRoute('POST', '/private/v1/convert/file'), false);
  assert.equal(isEnclaveRoute('POST', '/encrypted/v1/chat/completions'), false);
  assert.equal(isEnclaveRoute('POST', '/tinfoil/v1/chat/completions'), false);
  assert.equal(isEnclaveRoute('GET', '/private/v1/chat/completions'), false);
  // Text-to-speech (#397) is served here; the other audio routes are not.
  assert.equal(isEnclaveRoute('POST', '/v1/audio/speech'), true);
  assert.equal(isEnclaveRoute('OPTIONS', '/v1/audio/speech'), true);
  assert.equal(isEnclaveRoute('GET', '/v1/audio/speech'), false);
  assert.equal(isEnclaveRoute('POST', '/v1/audio/transcriptions'), false);
  assert.equal(isEnclaveRoute('GET', '/v1/audio/voices'), false);
  assert.equal(isEnclaveRoute('GET', '/v1/audio/models'), false);
  // Wrong method on an enclave path goes to horse-power, as api.ppq.ai does today.
  assert.equal(isEnclaveRoute('GET', '/v1/chat/completions'), false);
  assert.equal(isEnclaveRoute('POST', '/health'), false);
  assert.equal(isEnclaveRoute('GET', '/v1/models'), false);
  // The Anthropic Messages dialect is served here since #275, count_tokens
  // with it; any other subpath, and the Responses API, still go to horse-power.
  assert.equal(isEnclaveRoute('POST', '/v1/messages'), true);
  assert.equal(isEnclaveRoute('POST', '/v1/messages?beta=true'), true);
  assert.equal(isEnclaveRoute('OPTIONS', '/v1/messages'), true);
  assert.equal(isEnclaveRoute('POST', '/v1/messages/count_tokens'), true);
  assert.equal(isEnclaveRoute('GET', '/v1/messages'), false);
  assert.equal(isEnclaveRoute('POST', '/v1/messages/batches'), false);
  // The OpenAI Responses API is served here since #280, both spellings; the
  // stored-response routes still go to horse-power.
  assert.equal(isEnclaveRoute('POST', '/v1/responses'), true);
  assert.equal(isEnclaveRoute('POST', '/responses'), true);
  assert.equal(isEnclaveRoute('OPTIONS', '/v1/responses'), true);
  assert.equal(isEnclaveRoute('GET', '/v1/responses'), false);
  assert.equal(isEnclaveRoute('GET', '/v1/responses/resp_123'), false);
  assert.equal(isEnclaveRoute('POST', '/v1/responses/resp_123/cancel'), false);
  assert.equal(isEnclaveRoute('DELETE', '/keys/abc'), false);
  assert.equal(isEnclaveRoute('GET', '/hp/health'), false);
  assert.equal(rewritePath('/hp/health?x=1'), '/health?x=1');
  assert.equal(rewritePath('/v1/models'), '/v1/models');
});

// Oct 17-19 security reports (Bgs Parsiti, Raju Arling Toni; live-confirmed
// 2026-10-19): every spelling below was proxied to horse-power, whose Express
// router served it as /v1/chat/completions — outside the enclave, no receipt.
const NEAR_MISSES = [
  '/v1/chat/completions/',
  '/v1/chat/completions//',
  '/V1/Chat/Completions',
  '/v1/CHAT/completions',
  '//v1/chat/completions',
  '/v1//chat/completions',
  '/v1/chat//completions',
  '/%76%31/chat/completions',
  '/v1/chat/completions%2F',
  '/v1/%63hat/completions',
  '/v1/chat/completions/.',
  '/v1/chat/./completions',
  '/v1/x/../chat/completions',
  '/../v1/chat/completions',
  '/v1/chat/completions/?stream=true',
  '/V1/Chat/Completions?x=1',
  // Absolute-form request-targets (RFC 9112 §3.2.2) and fragments: Node hands
  // both to req.url verbatim, Express reads the path out of them.
  'http://api.ppq.ai/v1/chat/completions',
  'https://api.ppq.ai/v1/chat/completions?x=1',
  'HTTP://API.PPQ.AI//v1/chat/completions',
  'https://api.ppq.ai:443/V1/Chat/Completions/',
  '/v1/chat/completions#frag',
  '/v1/chat/completions#frag?x=1',
  'http://api.ppq.ai/v1/chat/completions#frag',
];

test('canonicalPath folds every spelling Express treats as one route into the literal key', () => {
  for (const p of NEAR_MISSES) {
    assert.equal(canonicalPath(p), '/v1/chat/completions', p);
  }
  // The literal keys are their own canonical form, every one of them.
  for (const key of Object.keys(ENCLAVE_ROUTES)) {
    assert.equal(canonicalPath(key), key, key);
  }
  assert.equal(canonicalPath('/'), '/');
  assert.equal(canonicalPath(''), '/');
  assert.equal(canonicalPath(undefined), '/');
  assert.equal(canonicalPath('/..'), '/');
  assert.equal(canonicalPath('/v1/models?x=1'), '/v1/models');
  // A malformed escape is kept as typed rather than thrown.
  assert.equal(canonicalPath('/v1/chat/completions%zz'), '/v1/chat/completions%zz');
  assert.equal(canonicalPath('/v1/chat/completions%'), '/v1/chat/completions%');
  // A different route, not a spelling of this one.
  assert.equal(canonicalPath('/v1/chat/completionsXYZ'), '/v1/chat/completionsxyz');
  // Absolute-form with no path, asterisk-form and authority-form name no route.
  assert.equal(canonicalPath('http://api.ppq.ai'), '/');
  assert.equal(canonicalPath('*'), '/*');
  assert.equal(canonicalPath('api.ppq.ai:443'), '/api.ppq.ai:443');
});

test('a near-miss of an enclave route is refused, the literal route is served, everything else is proxied', () => {
  for (const p of NEAR_MISSES) {
    assert.equal(isEnclaveRouteNearMiss(p), true, p);
    // Method-independent: a GET on the odd spelling is refused too.
    assert.equal(routeDecision('POST', p), 'refuse', p);
    assert.equal(routeDecision('GET', p), 'refuse', p);
    assert.equal(routeDecision('OPTIONS', p), 'refuse', p);
  }
  // The literal keys are never near-misses of themselves.
  for (const key of Object.keys(ENCLAVE_ROUTES)) {
    assert.equal(isEnclaveRouteNearMiss(key), false, key);
    assert.equal(isEnclaveRouteNearMiss(key + '?q=1'), false, key);
  }
  // Today's behaviour on the literal paths is unchanged.
  assert.equal(routeDecision('POST', '/v1/chat/completions'), 'enclave');
  assert.equal(routeDecision('POST', '/v1/chat/completions?x=1'), 'enclave');
  assert.equal(routeDecision('OPTIONS', '/v1/messages'), 'enclave');
  assert.equal(routeDecision('GET', '/health'), 'enclave');
  assert.equal(routeDecision('GET', '/private/.well-known/hpke-keys'), 'enclave');
  // Literal path, method we do not serve: still horse-power's to answer.
  assert.equal(routeDecision('GET', '/v1/chat/completions'), 'proxy');
  assert.equal(routeDecision('POST', '/health'), 'proxy');
  // Genuinely different paths keep flowing to horse-power, which 404s them.
  assert.equal(routeDecision('POST', '/v1/chat/completionsXYZ'), 'proxy');
  assert.equal(routeDecision('POST', '/v1/messages/batches'), 'proxy');
  assert.equal(routeDecision('GET', '/v1/responses/resp_123'), 'proxy');
  assert.equal(routeDecision('POST', '/private/v1/convert/file'), 'proxy');
  assert.equal(routeDecision('POST', '/encrypted/v1/chat/completions'), 'proxy');
  assert.equal(routeDecision('GET', '/v1/models'), 'proxy');
  assert.equal(routeDecision('GET', '/hp/health'), 'proxy');
  assert.equal(routeDecision('DELETE', '/keys/abc'), 'proxy');
  // The same class on the relay and dialect routes.
  assert.equal(routeDecision('POST', '/private/v1/chat/completions/'), 'refuse');
  assert.equal(routeDecision('POST', '/Private/V1/Chat/Completions'), 'refuse');
  assert.equal(routeDecision('POST', '/v1/messages/'), 'refuse');
  assert.equal(routeDecision('POST', '/V1/Responses'), 'refuse');
  assert.equal(routeDecision('POST', '/%64ecisions'), 'refuse');
  assert.equal(routeDecision('GET', '/Health'), 'refuse');
  assert.equal(routeDecision('GET', '/attestation/'), 'refuse');
});

test('a near-miss spelling never reaches horse-power: the enclave answers 404 itself', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'api.ppq.ai', port: hp.port, requestImpl: http.request, log: () => {} });
  const front = await enclaveFront(pt);
  const body = JSON.stringify({ model: 'openai/gpt-5.6-sol', messages: [{ role: 'user', content: 'secret' }] });
  for (const p of [
    '/v1/chat/completions/',
    '/V1/Chat/Completions',
    '//v1/chat/completions',
    '/%76%31/chat/completions',
    '/v1/messages/',
    'http://api.ppq.ai/v1/chat/completions',
    '/v1/chat/completions#frag',
  ]) {
    const r = await request(front, { method: 'POST', path: p, headers: { 'content-type': 'application/json' }, body });
    assert.equal(r.status, 404, p);
    assert.equal(r.headers['x-served-by'], 'enclave', p);
    assert.deepEqual(JSON.parse(r.body), { error: { message: 'Not found', code: 404 } });
  }
  assert.deepEqual(hp.seen, [], 'horse-power saw none of them');
  // Control: the literal route is served here, a different path is proxied.
  const served = await request(front, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body });
  assert.equal(served.status, 200);
  assert.equal(served.headers['x-served-by'], 'enclave');
  const proxied = await request(front, { method: 'POST', path: '/v1/chat/completionsXYZ', headers: { 'content-type': 'application/json' }, body });
  assert.equal(proxied.status, 404);
  assert.equal(proxied.body, 'hp-404');
  assert.equal(hp.seen.length, 1);
  assert.equal(hp.seen[0].url, '/v1/chat/completionsXYZ');
});

// Request-targets that are not origin-form (RFC 9112 §3.2). Node hands the
// absolute-form ones and `*` to req.url as typed.
const NOT_ORIGIN_FORM = [
  'http://other-host.example/x',
  'https://other-host.example/v1/models?limit=2',
  'http://user:pass@other-host.example/x',
  'http://api.ppq.ai/v1/models',
  'HTTP://API.PPQ.AI/keys/abc',
  'http://api.ppq.ai',
  'ws://other-host.example/ws/voice',
  '*',
  'other-host.example:443',
];

test('only an origin-form request-target is proxied; any other form is the enclave\'s to answer', () => {
  for (const url of ['/', '/v1/models', '/v1/models?limit=2', '/v1/models?x=1#frag', '/a?next=http://other-host.example/x', '//v1/models', '/*']) {
    assert.equal(isOriginForm(url), true, url);
  }
  for (const url of [...NOT_ORIGIN_FORM, '', undefined, null]) {
    assert.equal(isOriginForm(url), false, String(url));
  }
  for (const url of NOT_ORIGIN_FORM) {
    for (const method of ['GET', 'POST', 'OPTIONS', 'HEAD', 'DELETE']) {
      assert.equal(routeDecision(method, url), 'bad-target', `${method} ${url}`);
    }
  }
  // Origin-form, with a query and with a fragment, is proxied as before.
  assert.equal(routeDecision('GET', '/v1/models?limit=2'), 'proxy');
  assert.equal(routeDecision('GET', '/v1/models?x=1#frag'), 'proxy');
  assert.equal(routeDecision('OPTIONS', '/v1/models'), 'proxy');
  assert.equal(routeDecision('GET', '/a?next=http://other-host.example/x'), 'proxy');
  // A near-miss of an enclave route keeps its 404 in whichever form it is written.
  for (const p of NEAR_MISSES) assert.equal(routeDecision('POST', p), 'refuse', p);
  assert.equal(routeDecision('GET', 'http://api.ppq.ai/health'), 'refuse');
});

test('a request-target that is not origin-form never reaches horse-power: the enclave answers 400 itself', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'api.ppq.ai', port: hp.port, requestImpl: http.request, log: () => {} });
  const front = await enclaveFront(pt);
  for (const [method, path] of [
    ['GET', 'http://other-host.example/echo'],
    ['POST', 'https://other-host.example/echo'],
    ['GET', 'http://user:pass@other-host.example/echo'],
    ['GET', 'http://api.ppq.ai/echo'],
    ['OPTIONS', '*'],
  ]) {
    const r = await request(front, { method, path, body: method === 'POST' ? 'x' : undefined });
    assert.equal(r.status, 400, `${method} ${path}`);
    assert.equal(r.headers['x-served-by'], 'enclave', `${method} ${path}`);
    assert.deepEqual(JSON.parse(r.body), { error: { message: 'Bad request', code: 400 } });
  }
  assert.deepEqual(hp.seen, [], 'horse-power saw none of them');
  // A near-miss of an enclave route written in absolute-form is still a 404.
  const nearMiss = await request(front, { method: 'POST', path: 'http://api.ppq.ai/v1/chat/completions/', body: 'x' });
  assert.equal(nearMiss.status, 404);
  assert.deepEqual(hp.seen, []);
  // Origin-form is proxied as typed, query and fragment included.
  for (const path of ['/echo', '/echo?limit=2', '/echo?x=1#frag', '/echo?next=http://other-host.example/x']) {
    const r = await request(front, { path });
    assert.equal(r.status, 200, path);
    assert.equal(JSON.parse(r.body).url, path);
  }
  assert.deepEqual(hp.seen.map((s) => s.url), ['/echo', '/echo?limit=2', '/echo?x=1#frag', '/echo?next=http://other-host.example/x']);
});

test('an Upgrade whose request-target is not origin-form is refused with a 400 and never reaches horse-power', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  for (const target of ['http://other-host.example/ws/voice', 'http://user:pass@other-host.example/ws/voice', 'ws://other-host.example/ws/voice']) {
    const sock = net.connect(front, '127.0.0.1');
    await once(sock, 'connect');
    sock.write(`GET ${target} HTTP/1.1\r\nHost: api.ppq.ai\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
    let buf = '';
    sock.on('data', (d) => (buf += d.toString('utf8')));
    await once(sock, 'close');
    assert.ok(buf.startsWith('HTTP/1.1 400 Bad Request\r\n'), `${target}: ${buf}`);
    assert.ok(buf.endsWith('{"error":"Bad Request"}'), `${target}: ${buf}`);
  }
  assert.deepEqual(hp.seen, [], 'horse-power saw none of them');
  assert.equal(pt.inflight(), 0);
});

test('outbound headers: hop-by-hop, connection-named, IP claims and x-ppq-client-ip* are stripped; host replaced', () => {
  const out = outboundHeaders(
    {
      host: 'api.ppq.ai',
      authorization: 'Bearer k',
      'content-type': 'application/json',
      connection: 'keep-alive, x-custom-hop',
      'x-custom-hop': 'gone',
      'keep-alive': 'timeout=5',
      'transfer-encoding': 'chunked',
      'x-forwarded-for': '1.2.3.4',
      'x-client-ip': '1.2.3.4',
      'cf-connecting-ip': '1.2.3.4',
      forwarded: 'for=1.2.3.4',
      'x-ppq-client-ip': '9.9.9.9',
      'x-ppq-client-ip-mac': 'deadbeef',
      'x-request-id': 'abc',
      trailer: 'x-usage',
    },
    { host: 'backend.example' },
  );
  assert.deepEqual(out, {
    authorization: 'Bearer k',
    'content-type': 'application/json',
    'x-request-id': 'abc',
    host: 'backend.example',
  });
});

test('outbound headers: the MAC pair is added only when the enclave knows the address; upgrade keeps its headers', () => {
  const out = outboundHeaders(
    { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'k' },
    { host: 'h', clientIp: '203.0.113.9', mac: 'abc', keepUpgrade: true },
  );
  assert.deepEqual(out, {
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-key': 'k',
    host: 'h',
    'x-ppq-client-ip': '203.0.113.9',
    'x-ppq-client-ip-mac': 'abc',
  });
  assert.equal(outboundHeaders({}, { host: 'h', clientIp: '203.0.113.9' })['x-ppq-client-ip'], undefined);
});

test('handshake headers: no body fields, a Connection the proxy sets, the client\'s Upgrade and Sec-WebSocket-* as sent', () => {
  const inbound = {
    host: 'api.ppq.ai',
    connection: 'keep-alive, Upgrade, x-hop',
    upgrade: 'websocket',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'sec-websocket-version': '13',
    'sec-websocket-protocol': 'voice.v1',
    'sec-websocket-extensions': 'permessage-deflate',
    'content-length': '34',
    expect: '100-continue',
    trailer: 'x-usage',
    'x-hop': '1',
    'x-ppq-client': 'web',
  };
  assert.deepEqual(handshakeHeaders(inbound, { host: 'h', clientIp: '203.0.113.9', mac: 'abc' }), {
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'sec-websocket-version': '13',
    'sec-websocket-protocol': 'voice.v1',
    'sec-websocket-extensions': 'permessage-deflate',
    'x-ppq-client': 'web',
    host: 'h',
    'x-ppq-client-ip': '203.0.113.9',
    'x-ppq-client-ip-mac': 'abc',
  });
  // `outboundHeaders` itself is as it was, for `handle` and with `keepUpgrade`
  // (it never returns `trailer`, on any path).
  const plain = outboundHeaders(inbound, { host: 'h' });
  assert.deepEqual([plain['content-length'], plain.expect, plain.trailer], ['34', '100-continue', undefined]);
  const kept = outboundHeaders(inbound, { host: 'h', keepUpgrade: true });
  assert.deepEqual([kept.connection, kept['content-length'], kept.expect, kept.trailer], ['keep-alive, Upgrade, x-hop', '34', '100-continue', undefined]);
});

test('enclaveClientIpMac is HMAC-SHA256 hex over "ip|minute" (mirrored in horse-power)', () => {
  const expected = createHmac('sha256', 's3cret').update('203.0.113.9|29827762').digest('hex');
  assert.equal(enclaveClientIpMac('203.0.113.9', 29827762, 's3cret'), expected);
});

test('response headers drop what Node manages and what the upstream Connection header nominates', () => {
  assert.deepEqual(
    responseHeaders({
      connection: 'close, x-internal-hop',
      'x-internal-hop': 'gone',
      'keep-alive': 'x',
      'transfer-encoding': 'chunked',
      te: 'trailers',
      upgrade: 'h2c',
      'proxy-authenticate': 'Basic',
      'proxy-connection': 'close',
      trailer: 'x-usage',
      'x-a': '1',
    }),
    { trailer: 'x-usage', 'x-a': '1' },
  );
});

test('a proxied request reaches horse-power verbatim and the answer comes back verbatim', async () => {
  const hp = await fakeHp();
  const events = [];
  const pt = createPassthrough({
    host: 'api.ppq.ai',
    port: hp.port,
    requestImpl: http.request,
    onEvent: (c) => events.push(c),
  });
  const front = await enclaveFront(pt);
  const r = await request(front, {
    method: 'PUT',
    path: '/echo?q=1&r=2',
    headers: { 'content-type': 'text/plain', 'x-request-id': 'rid-1', 'x-forwarded-for': '6.6.6.6' },
    body: 'hello hp',
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-hp-custom'], 'yes');
  assert.equal(r.headers['access-control-allow-origin'], '*');
  assert.deepEqual(r.headers['set-cookie'], ['a=1', 'b=2']);
  assert.deepEqual(JSON.parse(r.body), { method: 'PUT', url: '/echo?q=1&r=2', bytes: 8, text: 'hello hp' });
  const got = hp.seen[0];
  assert.equal(got.headers.host, 'api.ppq.ai');
  assert.equal(got.headers['x-request-id'], 'rid-1');
  assert.equal(got.headers['x-forwarded-for'], undefined);
  assert.equal(got.headers['x-ppq-client-ip'], undefined);
  assert.deepEqual(events, []);
  assert.equal(pt.inflight(), 0);
});

test('non-2xx from horse-power passes through untouched', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/status' });
  assert.equal(r.status, 418);
  assert.equal(r.body, '{"error":"teapot"}');
});

test('the decision is per request: /v1/models then a chat call on ONE keep-alive connection', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const a = await request(front, { path: '/echo', agent });
    const b = await request(front, { method: 'POST', path: '/v1/chat/completions', agent, body: '{}' });
    const c = await request(front, { path: '/echo', agent });
    assert.equal(a.status, 200);
    assert.equal(b.headers['x-served-by'], 'enclave');
    assert.equal(b.body, '{"enclave":true}');
    assert.equal(c.status, 200);
    // Exactly the two proxied requests reached horse-power; the chat never did.
    assert.deepEqual(
      hp.seen.map((s) => s.url),
      ['/echo', '/echo'],
    );
  } finally {
    agent.destroy();
  }
});

test('OPTIONS and HEAD on a proxied route go to horse-power; OPTIONS on a chat path stays in the enclave', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  await request(front, { method: 'OPTIONS', path: '/keys' });
  await request(front, { method: 'HEAD', path: '/echo' });
  const own = await request(front, { method: 'OPTIONS', path: '/v1/chat/completions' });
  assert.deepEqual(
    hp.seen.map((s) => `${s.method} ${s.url}`),
    ['OPTIONS /keys', 'HEAD /echo'],
  );
  assert.equal(own.headers['x-served-by'], 'enclave');
});

test('/hp/health is rewritten to horse-power /health', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/hp/health' });
  assert.equal(r.body, 'hp-health');
  assert.equal(hp.seen[0].url, '/health');
});

test('a stream is relayed as it arrives, not buffered', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/stream' });
  assert.equal(r.body, 'data: one\n\ndata: two\n\ndata: [DONE]\n\n');
  assert.ok(r.arrivals.length >= 2, `expected progressive chunks, got ${r.arrivals.length}`);
  assert.ok(r.arrivals[r.arrivals.length - 1] - r.arrivals[0] >= 50, 'chunks should be spread over time');
});

test('trailers survive the hop', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/trailers' });
  assert.equal(r.headers.trailer, 'x-usage');
  assert.equal(r.body, 'body');
  assert.equal(r.trailers['x-usage'], 'prompt=1');
});

/** Send raw bytes, resolve with everything received once `until` matches or the socket closes. */
function rawRequest(port, text, until = /\r\n\r\n/) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let got = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer: ${JSON.stringify(got)}`));
    }, 3000);
    const done = () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(got);
    };
    socket.on('data', (d) => {
      got += d.toString('latin1');
      if (until.test(got)) done();
    });
    socket.on('error', reject);
    socket.on('close', done);
  });
}

test('a response announces trailers only to a client that can receive them', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  // Every version Node's parser accepts on the request line besides 1.1.
  for (const version of ['0.9', '1.0', '2.0']) {
    // Read to the close: nothing may follow the body.
    const got = await rawRequest(front, `GET /trailers HTTP/${version}\r\nHost: x\r\n\r\n`, /$^/);
    assert.match(got, /^HTTP\/1\.1 200 /, version);
    assert.doesNotMatch(got, /trailer:/i, version);
    assert.match(got, /\r\n\r\nbody$/, version);
  }
  assert.equal(pt.inflight(), 0);
});

test('a `Trailer` from horse-power on an answer that cannot carry one is dropped, not relayed', async () => {
  // Raw, because Node's own server refuses to send these shapes.
  const answers = {
    HEAD: 'HTTP/1.1 200 OK\r\nTrailer: x-usage\r\nTransfer-Encoding: chunked\r\n\r\n',
    GET: 'HTTP/1.1 200 OK\r\nTrailer: x-usage\r\nContent-Length: 4\r\n\r\nbody',
    DELETE: 'HTTP/1.1 204 No Content\r\nTrailer: x-usage\r\n\r\n',
  };
  const port = await listen(
    net.createServer((s) => {
      s.on('error', () => {});
      s.on('data', (d) => s.end(answers[d.toString('latin1').split(' ')[0]]));
    }),
  );
  const pt = createPassthrough({ host: 'h', port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  for (const [method, answer] of Object.entries(answers)) {
    const got = await rawRequest(front, `${method} /x HTTP/1.1\r\nHost: x\r\n\r\n`);
    assert.equal(got.split('\r\n')[0], answer.split('\r\n')[0], method);
    assert.doesNotMatch(got, /trailer:/i, method);
  }
  await waitFor(() => pt.inflight() === 0, 'the slots to be released');
});

test('canAnnounceTrailers: HTTP/1.1, a response with a body, no declared length', () => {
  const req = (over) => ({ method: 'GET', httpVersion: '1.1', ...over });
  assert.equal(canAnnounceTrailers(req(), 200), true);
  for (const httpVersion of ['0.9', '1.0', '2.0']) assert.equal(canAnnounceTrailers(req({ httpVersion }), 200), false, httpVersion);
  assert.equal(canAnnounceTrailers(req({ method: 'HEAD' }), 200), false);
  for (const status of [101, 204, 304]) assert.equal(canAnnounceTrailers(req(), status), false, String(status));
  assert.equal(canAnnounceTrailers(req(), 200, { 'content-length': '4' }), false);
});

test('a large body streams through byte-exact', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const big = Buffer.alloc(5 * 1024 * 1024, 'x');
  const r = await request(front, { method: 'POST', path: '/echo', headers: { 'content-type': 'application/octet-stream' }, body: big });
  assert.equal(JSON.parse(r.body).bytes, big.length);
});

test('horse-power unreachable: a content-free 502 and one report, never a hang', async () => {
  // Grab a free port and release it, so nothing listens there.
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const events = [];
  const pt = createPassthrough({ host: 'h', port: deadPort, requestImpl: http.request, onEvent: (c, f) => events.push([c, f]) });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/v1/models' });
  assert.equal(r.status, 502);
  assert.deepEqual(JSON.parse(r.body), { error: { message: 'upstream unavailable', type: 'server_error', code: 502 } });
  // The reason rides the report as a token: the enclave has no console in
  // production, so this is the only place the errno can be read.
  assert.deepEqual(events, [['passthrough_unreachable', { reason: 'ECONNREFUSED', reused_socket: false, attempts: 1 }]]);
  assert.equal(pt.inflight(), 0);
});

/**
 * A request implementation whose first call fails the way a pooled socket
 * that horse-power already closed fails — ECONNRESET on a reused socket before
 * any status line — and whose later calls are real http.request calls.
 */
function staleThenReal(failures, code = 'ECONNRESET') {
  const calls = [];
  const impl = (opts, cb) => {
    calls.push({ agent: opts.agent, method: opts.method });
    if (calls.length <= failures) {
      const fake = new EventEmitter();
      fake.reusedSocket = true;
      fake.setTimeout = () => {};
      fake.destroy = () => {};
      fake.end = () => queueMicrotask(() => fake.emit('error', Object.assign(new Error('read ECONNRESET'), { code })));
      fake.write = () => true;
      fake.once = fake.on.bind(fake);
      // pipe() target contract: writable-ish. The body is empty for these
      // methods, so end() is what fires.
      fake.emit = EventEmitter.prototype.emit;
      fake.on('pipe', () => {});
      return fake;
    }
    return http.request(opts, cb);
  };
  return { impl, calls };
}

test('a stale pooled socket on a GET is retried once, on a fresh connection, and the client never sees it', async () => {
  const hp = await fakeHp();
  const events = [];
  const { impl, calls } = staleThenReal(1);
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: impl, onEvent: (c, f) => events.push([c, f]) });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/echo' });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).method, 'GET');
  assert.equal(calls.length, 2);
  // The retry must not draw from the pool that produced the stale socket.
  assert.equal(calls[1].agent, false);
  assert.deepEqual(events, []);
  assert.equal(pt.inflight(), 0);
});

test('a stale socket is retried only once: a second failure is reported with attempts: 2', async () => {
  const hp = await fakeHp();
  const events = [];
  const { impl, calls } = staleThenReal(2);
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: impl, onEvent: (c, f) => events.push([c, f]) });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/echo' });
  assert.equal(r.status, 502);
  assert.equal(calls.length, 2);
  assert.deepEqual(events, [['passthrough_unreachable', { reason: 'ECONNRESET', reused_socket: true, attempts: 2 }]]);
  assert.equal(pt.inflight(), 0);
});

test('a POST on a stale socket is never retried: its body may already have been read', async () => {
  const hp = await fakeHp();
  const events = [];
  const { impl, calls } = staleThenReal(1);
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: impl, onEvent: (c, f) => events.push([c, f]) });
  const front = await enclaveFront(pt);
  const r = await request(front, { method: 'POST', path: '/echo', body: '{"a":1}' });
  assert.equal(r.status, 502);
  assert.equal(calls.length, 1);
  assert.deepEqual(events, [['passthrough_unreachable', { reason: 'ECONNRESET', reused_socket: true, attempts: 1 }]]);
  assert.equal(pt.inflight(), 0);
});

test('a GET that declares a body is not retried: the body cannot be replayed', async () => {
  const hp = await fakeHp();
  const events = [];
  const { impl, calls } = staleThenReal(1);
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: impl, onEvent: (c, f) => events.push([c, f]) });
  const front = await enclaveFront(pt);
  const r = await request(front, { method: 'GET', path: '/echo', headers: { 'content-length': '6' }, body: 'framed' });
  assert.equal(r.status, 502);
  assert.equal(calls.length, 1);
  assert.deepEqual(events, [['passthrough_unreachable', { reason: 'ECONNRESET', reused_socket: true, attempts: 1 }]]);
});

test('a body keeps its framing on every method: horse-power reads one request, body intact', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const body = 'GET /health HTTP/1.1\r\nHost: h\r\n\r\n';
  const framings = {
    chunked: { 'transfer-encoding': 'chunked' },
    'connection-named length': { connection: 'content-length', 'content-length': String(body.length) },
    length: { 'content-length': String(body.length) },
  };
  for (const method of ['GET', 'HEAD', 'DELETE', 'OPTIONS', 'POST']) {
    for (const [name, headers] of Object.entries(framings)) {
      const before = hp.seen.length;
      const r = await request(front, { method, path: '/echo', headers, body });
      assert.equal(r.status, 200, `${method} ${name}`);
      // A body read as a second request would show up here.
      await new Promise((res) => setTimeout(res, 30));
      assert.equal(hp.seen.length, before + 1, `${method} ${name}: one request upstream`);
      const got = hp.seen[before];
      assert.equal(got.url, '/echo', `${method} ${name}`);
      assert.equal(got.body.toString('utf8'), body, `${method} ${name}: body intact`);
      const chunked = name === 'chunked';
      assert.equal(got.headers['transfer-encoding'], chunked ? 'chunked' : undefined, `${method} ${name}`);
      assert.equal(got.headers['content-length'], chunked ? undefined : String(body.length), `${method} ${name}`);
    }
  }
  assert.equal(pt.inflight(), 0);
});

/**
 * A fake horse-power that answers `/early` as soon as it has the headers, the
 * way a route answers that decides on them alone, and any other path once the
 * body is in. It records each request with the connection it arrived on, and
 * never closes an idle connection itself while a test runs.
 */
async function earlyHp() {
  const seen = [];
  const conns = [];
  const server = http.createServer((req, res) => {
    const rec = { url: req.url, conn: conns.indexOf(req.socket), body: '', complete: false };
    seen.push(rec);
    req.on('data', (c) => (rec.body += c.toString('latin1')));
    req.on('end', () => {
      rec.complete = true;
      if (req.url !== '/early') res.end(`hp:${req.url}`);
    });
    req.on('error', () => {});
    if (req.url === '/early') {
      res.writeHead(401, { 'content-type': 'text/plain', trailer: 'x-usage' });
      res.write('early');
      res.addTrailers({ 'x-usage': 'none' });
      res.end();
    }
  });
  server.keepAliveTimeout = 60_000;
  server.on('connection', (s) => conns.push(s));
  const port = await listen(server);
  return { port, seen, open: () => conns.filter((s) => !s.destroyed).length };
}

/** The early answer as the front relays it: chunked, trailers after the last chunk. */
const EARLY_ANSWER_END = '5\r\nearly\r\n0\r\nx-usage: none\r\n\r\n';

/** A raw client connection to the front: what has arrived on it, and whether it is closed. */
async function rawClient(port) {
  const sock = net.connect(port, '127.0.0.1');
  let text = '';
  let closed = false;
  sock.on('data', (d) => (text += d.toString('latin1')));
  sock.on('error', () => {});
  sock.on('close', () => (closed = true));
  await once(sock, 'connect');
  return { write: (s) => sock.write(s), destroy: () => sock.destroy(), text: () => text, closed: () => closed };
}

test('once horse-power has answered, a request whose body never completes does not keep its upstream connection', async () => {
  const hp = await earlyHp();
  // One kept-alive socket to horse-power, so a held one would be the only one.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const pt = createPassthrough({
    host: 'h',
    port: hp.port,
    requestImpl: (o, cb) => http.request({ ...o, agent: o.agent === false ? false : agent }, cb),
  });
  const front = await enclaveFront(pt);
  const unfinished = 'POST /early HTTP/1.1\r\nHost: h\r\nContent-Length: 1000\r\n\r\npartial';

  // The client leaves after the answer...
  const gone = await rawClient(front);
  gone.write(unfinished);
  await waitFor(() => gone.text().endsWith(EARLY_ANSWER_END), 'the answer on the first connection');
  gone.destroy();
  await waitFor(() => hp.open() === 0, 'the upstream connection of the first request to close', 1500);

  // ...or stays and sends nothing more.
  const silent = await rawClient(front);
  silent.write(unfinished);
  await waitFor(() => silent.text().endsWith(EARLY_ANSWER_END), 'the answer on the second connection');
  await waitFor(() => hp.open() === 0, 'the upstream connection of the second request to close', 1500);
  assert.equal(pt.inflight(), 0);

  // The agent's one socket is there for the next request.
  const r = await request(front, { path: '/v1/models' });
  assert.equal(r.body, 'hp:/v1/models');
  assert.deepEqual(
    hp.seen.map((s) => [s.url, s.complete]),
    [
      ['/early', false],
      ['/early', false],
      ['/v1/models', true],
    ],
  );
  silent.destroy();
  agent.destroy();
});

test('an early answer, then the rest of the body: the whole response, one request upstream, and the connection goes on', async () => {
  const hp = await earlyHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const rest = 'GET /v1/in-body HTTP/1.1\r\nHost: h\r\n\r\n';
  const client = await rawClient(front);
  client.write(`POST /early HTTP/1.1\r\nHost: h\r\nContent-Length: ${'partial'.length + rest.length}\r\n\r\npartial`);
  await waitFor(() => client.text().endsWith(EARLY_ANSWER_END), 'the early answer');
  // The response is whole, trailers included, while the body is still open.
  assert.ok(client.text().startsWith('HTTP/1.1 401 Unauthorized\r\n'), client.text());
  assert.match(client.text(), /\r\ntrailer: x-usage\r\n/i);
  // The upstream request ended with its response: it does not wait for the rest.
  await waitFor(() => hp.open() === 0, 'the upstream connection to close');
  // The rest is still body of that request: it is read and dropped here, and
  // the next request on the connection is the next request.
  client.write(rest);
  client.write('GET /v1/models HTTP/1.1\r\nHost: h\r\n\r\n');
  await waitFor(() => client.text().endsWith('hp:/v1/models'), 'the answer to the next request');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(
    hp.seen.map((s) => s.url),
    ['/early', '/v1/models'],
  );
  assert.equal((client.text().match(/HTTP\/1\.1 \d+/g) || []).length, 2);
  assert.equal(client.closed(), false);
  assert.equal(pt.inflight(), 0);
  client.destroy();
});

test('a body that is complete when horse-power answers is delivered whole, and its connection is pooled again', async () => {
  const hp = await earlyHp();
  const agent = new http.Agent({ keepAlive: true });
  const pt = createPassthrough({
    host: 'h',
    port: hp.port,
    requestImpl: (o, cb) => http.request({ ...o, agent: o.agent === false ? false : agent }, cb),
  });
  const front = await enclaveFront(pt);
  const body = 'GET /v1/in-body HTTP/1.1\r\nHost: h\r\n\r\n';
  // Headers first, the body a moment later, then horse-power's early answer.
  const client = await rawClient(front);
  client.write(`POST /early HTTP/1.1\r\nHost: h\r\nContent-Length: ${body.length}\r\n\r\n`);
  await new Promise((r) => setTimeout(r, 50));
  client.write(body);
  await waitFor(() => client.text().endsWith(EARLY_ANSWER_END), 'the answer');
  await waitFor(() => hp.seen[0]?.complete === true, 'the body upstream');
  assert.equal(hp.seen[0].body, body);
  // An ordinary request with a body, then one without: all three on one
  // upstream connection, which is still open.
  const posted = await request(front, { method: 'POST', path: '/v1/thing', body: '{"a":1}' });
  assert.equal(posted.body, 'hp:/v1/thing');
  const got = await request(front, { path: '/v1/models' });
  assert.equal(got.body, 'hp:/v1/models');
  assert.deepEqual(
    hp.seen.map((s) => [s.url, s.conn, s.complete]),
    [
      ['/early', 0, true],
      ['/v1/thing', 0, true],
      ['/v1/models', 0, true],
    ],
  );
  assert.equal(hp.open(), 1);
  assert.equal(pt.inflight(), 0);
  client.destroy();
  agent.destroy();
});

test('a request Trailer header is not forwarded, whatever the method or framing', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  // Written on a raw socket: Node's own client refuses to send this header
  // with an unchunked body.
  const send = async (text) => {
    const sock = net.connect(front, '127.0.0.1');
    await once(sock, 'connect');
    sock.write(text);
    let buf = '';
    sock.on('data', (d) => (buf += d.toString('utf8')));
    await once(sock, 'close');
    return buf;
  };
  const shapes = {
    'no body': { framing: '', wire: '', body: '' },
    length: { framing: 'Content-Length: 2\r\n', wire: 'hi', body: 'hi' },
    chunked: { framing: 'Transfer-Encoding: chunked\r\n', wire: '2\r\nhi\r\n0\r\n\r\n', body: 'hi' },
  };
  for (const method of ['GET', 'HEAD', 'DELETE', 'OPTIONS', 'POST']) {
    for (const [name, shape] of Object.entries(shapes)) {
      const before = hp.seen.length;
      const answer = await send(
        `${method} /echo HTTP/1.1\r\nHost: x\r\nConnection: close\r\nTrailer: x-checksum\r\nX-Kept: 1\r\n${shape.framing}\r\n${shape.wire}`,
      );
      assert.ok(answer.startsWith('HTTP/1.1 200 OK\r\n'), `${method} ${name}: ${answer.split('\r\n')[0]}`);
      assert.equal(hp.seen.length, before + 1, `${method} ${name}: one request upstream`);
      const got = hp.seen[before];
      assert.equal(got.headers.trailer, undefined, `${method} ${name}`);
      assert.equal(got.headers['x-kept'], '1', `${method} ${name}`);
      assert.equal(got.body.toString('utf8'), shape.body, `${method} ${name}: body intact`);
    }
  }
  assert.equal(pt.inflight(), 0);
});

test('an Upgrade request with a Trailer header is forwarded without it', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/deny-hop HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nTrailer: x-checksum\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => (buf += d.toString('utf8')));
  await once(sock, 'close');
  assert.ok(buf.startsWith('HTTP/1.1 403 Forbidden\r\n'), buf.split('\r\n\r\n')[0]);
  assert.equal(pt.inflight(), 0);
});

test('outbound headers never carry trailer, with or without the upgrade pair', () => {
  const inbound = { trailer: 'x-checksum', connection: 'Upgrade', upgrade: 'websocket', accept: '*/*' };
  for (const keepUpgrade of [false, true]) {
    const out = outboundHeaders(inbound, { host: 'h', keepUpgrade });
    assert.equal(out.trailer, undefined);
    assert.equal(out.accept, '*/*');
  }
});

test('hasNoBody: only an absent or zero content-length with no transfer-encoding counts as bodiless', () => {
  assert.equal(hasNoBody({}), true);
  assert.equal(hasNoBody({ 'content-length': '0' }), true);
  assert.equal(hasNoBody({ 'content-length': '12' }), false);
  assert.equal(hasNoBody({ 'transfer-encoding': 'chunked' }), false);
  assert.equal(hasNoBody({ 'content-length': '0', 'transfer-encoding': 'chunked' }), false);
  assert.equal(hasNoBody(undefined), false);
});

test('the connect timeout outlasts the Azure front end and stays inside the nginx arm and the NLB', () => {
  // Azure App Service closes an idle request at 230 s with its own 502; the
  // nginx stream arm's proxy_timeout is 300 s; the NLB's idle timeout is 350 s.
  // The enclave must be the second to give up, never the first: a 60 s value
  // cut real 63–186 s image generations that horse-power then completed and billed.
  assert.ok(CONNECT_TIMEOUT_MS > 230_000, `must outlast the Azure front end (got ${CONNECT_TIMEOUT_MS})`);
  assert.ok(CONNECT_TIMEOUT_MS < 300_000, `must stay inside the nginx arm's proxy_timeout (got ${CONNECT_TIMEOUT_MS})`);
});

test('the default connect timeout is the exported constant, and a caller can still shorten it', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  assert.equal(pt.connectTimeoutMs(), CONNECT_TIMEOUT_MS);
  const short = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request, connectTimeoutMs: 40 });
  assert.equal(short.connectTimeoutMs(), 40);
});

test('failureReason is a closed vocabulary: errno codes pass, messages become tokens, anything else is OTHER', () => {
  assert.equal(failureReason(Object.assign(new Error('x'), { code: 'ECONNRESET' })), 'ECONNRESET');
  assert.equal(failureReason(Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })), 'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.equal(failureReason(new Error('connect timeout')), 'CONNECT_TIMEOUT');
  assert.equal(failureReason(new Error('socket hang up')), 'SOCKET_HANG_UP');
  assert.equal(failureReason(new Error('upstream said: the prompt was "secret"')), 'OTHER');
  assert.equal(failureReason(Object.assign(new Error('x'), { code: 'not a code' })), 'OTHER');
  assert.equal(failureReason(null), 'OTHER');
});

test('the client-IP MAC pair is added when the socket carries an address and a secret is configured', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({
    host: 'h',
    port: hp.port,
    requestImpl: http.request,
    secret: 's3cret',
    now: () => 29827762 * 60_000 + 15_000,
  });
  const server = http.createServer((req, res) => {
    req.socket.clientIp = '203.0.113.9'; // what the PROXY-protocol listener will set
    pt.handle(req, res);
  });
  const front = await listen(server);
  await request(front, { path: '/echo', headers: { 'x-ppq-client-ip': '1.1.1.1', 'x-ppq-client-ip-mac': 'forged' } });
  const got = hp.seen[0].headers;
  assert.equal(got['x-ppq-client-ip'], '203.0.113.9');
  assert.equal(got['x-ppq-client-ip-mac'], enclaveClientIpMac('203.0.113.9', 29827762, 's3cret'));
});

test('forged x-ppq-pii-calls headers never reach horse-power on any proxied route', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  await request(front, { path: '/echo', headers: { 'x-ppq-pii-calls': '0', 'x-ppq-pii-calls-mac': 'forged' } });
  assert.equal(hp.seen[0].headers['x-ppq-pii-calls'], undefined);
  assert.equal(hp.seen[0].headers['x-ppq-pii-calls-mac'], undefined);
});

test('an Upgrade is spliced: 101 relayed, early bytes delivered, both directions flow', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write(
    'GET /ws/transcribe HTTP/1.1\r\nHost: api.ppq.ai\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\nearly',
  );
  let buf = '';
  const until = (pred) =>
    new Promise((resolve) => {
      const check = () => {
        if (pred(buf)) resolve();
      };
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        check();
      });
      check();
    });
  await until((b) => b.includes('echo:early'));
  assert.ok(buf.startsWith('HTTP/1.1 101 Switching Protocols\r\n'));
  assert.ok(/x-hp-ws: 1/i.test(buf));
  sock.write('later');
  await until((b) => b.includes('echo:later'));
  sock.destroy();
  const seen = hp.seen.find((s) => s.upgrade);
  assert.equal(seen.headers.host, 'h');
  assert.equal(seen.headers.upgrade, 'websocket');
});

test('an Upgrade horse-power declines is relayed as its own answer', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/deny HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => (buf += d.toString('utf8')));
  await once(sock, 'close');
  assert.ok(buf.startsWith('HTTP/1.1 403 Forbidden\r\n'), buf);
  assert.ok(buf.endsWith('denied'), buf);
});

test('the inflight cap answers 503 without touching horse-power', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request, maxInflight: 0 });
  const front = await enclaveFront(pt);
  const r = await request(front, { path: '/echo' });
  assert.equal(r.status, 503);
  assert.equal(hp.seen.length, 0);
});

test('a declined upgrade with a chunked body is relayed decoded, without transfer framing', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/deny-chunked HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => (buf += d.toString('utf8')));
  await once(sock, 'close');
  const [head, body] = buf.split('\r\n\r\n');
  assert.ok(head.startsWith('HTTP/1.1 403 Forbidden\r\n'), head);
  assert.ok(!/transfer-encoding/i.test(head), head);
  assert.ok(/x-hp-note: kept/i.test(head), head);
  assert.ok(/connection: close/i.test(head), head);
  assert.equal(body, '{"a":1}\n');
  assert.equal(pt.inflight(), 0);
});

test('horse-power unreachable on an upgrade: the 502 body reaches the client before the close', async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const events = [];
  const pt = createPassthrough({ host: 'h', port: deadPort, requestImpl: http.request, onEvent: (c, f) => events.push([c, f]) });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/transcribe HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => (buf += d.toString('utf8')));
  await once(sock, 'close');
  assert.ok(buf.startsWith('HTTP/1.1 502 Bad Gateway\r\n'), buf);
  assert.ok(buf.endsWith('"code":502}}'), buf);
  assert.deepEqual(events, [['passthrough_unreachable', { reason: 'ECONNREFUSED', reused_socket: false, attempts: 1 }]]);
  assert.equal(pt.inflight(), 0);
});

test('the inflight cap applies to upgrades too, and is released when the conversation ends', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request, maxInflight: 1 });
  const front = await enclaveFront(pt);
  const open = (path) => {
    const s = net.connect(front, '127.0.0.1');
    return once(s, 'connect').then(() => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      return s;
    });
  };
  const first = await open('/ws/transcribe');
  let a = '';
  first.on('data', (d) => (a += d.toString('utf8')));
  await waitFor(() => a.startsWith('HTTP/1.1 101'), 'the 101 on the first upgrade');
  assert.equal(pt.inflight(), 1);
  // Second upgrade while the first is open: refused, horse-power untouched.
  const second = await open('/ws/transcribe');
  let b = '';
  second.on('data', (d) => (b += d.toString('utf8')));
  await once(second, 'close');
  assert.ok(b.startsWith('HTTP/1.1 503 Service Unavailable\r\n'), b);
  assert.equal(hp.seen.filter((s) => s.upgrade).length, 1);
  // Closing the first releases the slot.
  first.destroy();
  await waitFor(() => pt.inflight() === 0, 'the slot to be released');
});

test('a client that closes before the handshake releases the slot and reports nothing', async () => {
  // An upstream that accepts the connection and never answers, so the
  // handshake is still pending when the client leaves.
  // Reading (resume) matters: a paused raw socket never sees the peer's FIN.
  const silent = net.createServer((c) => {
    c.resume();
    c.on('end', () => c.destroy());
  });
  const silentPort = await listen(silent);
  const events = [];
  const pt = createPassthrough({ host: 'h', port: silentPort, requestImpl: http.request, onEvent: (c) => events.push(c) });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/transcribe HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  await waitFor(() => pt.inflight() === 1, 'the upgrade to be counted');
  sock.destroy();
  await waitFor(() => pt.inflight() === 0, 'the slot to be released after the client left');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(events, []);
});

test('a declined upgrade never advertises trailers or other hop-by-hop fields', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/deny-hop HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => (buf += d.toString('utf8')));
  await once(sock, 'close');
  const head = buf.split('\r\n\r\n')[0];
  assert.ok(head.startsWith('HTTP/1.1 403 Forbidden\r\n'), head);
  const names = head.split('\r\n').slice(1).map((l) => l.split(':')[0].toLowerCase());
  for (const bad of ['trailer', 'te', 'x-internal-hop', 'keep-alive', 'proxy-authenticate']) {
    assert.ok(!names.includes(bad), `${bad} leaked: ${head}`);
  }
  assert.ok(names.includes('x-hp-note'), head);
  assert.ok(names.includes('connection'), head);
});

test('a relayed 101 keeps connection/upgrade but drops nominated and other hop-by-hop fields', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/accept-hop HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => (buf += d.toString('utf8')));
  await waitFor(() => buf.includes('\r\n\r\n'), 'the 101 head');
  const head = buf.split('\r\n\r\n')[0];
  const names = head.split('\r\n').slice(1).map((l) => l.split(':')[0].toLowerCase());
  assert.ok(head.startsWith('HTTP/1.1 101'), head);
  assert.ok(names.includes('connection') && names.includes('upgrade') && names.includes('x-hp-ws'), head);
  assert.ok(!names.includes('x-internal-hop') && !names.includes('keep-alive'), head);
  sock.write('ping');
  await waitFor(() => buf.includes('echo:ping'), 'the echo through the splice');
  sock.destroy();
});

test('a slow declined-upgrade body is not cut by the connect timeout, and no 502 is appended', async () => {
  const hp = await fakeHp();
  const events = [];
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request, connectTimeoutMs: 40, onEvent: (c) => events.push(c) });
  const front = await enclaveFront(pt);
  const sock = net.connect(front, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET /ws/deny-slow HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => (buf += d.toString('utf8')));
  await once(sock, 'close');
  assert.ok(buf.startsWith('HTTP/1.1 403 Forbidden\r\n'), buf);
  assert.ok(buf.endsWith('\r\n\r\ndenied'), buf);
  assert.ok(!buf.includes('502'), buf);
  assert.deepEqual(events, []);
  assert.equal(pt.inflight(), 0);
});

/** One raw request on a fresh socket to `port`; resolves with everything received once `done(buf)` or the close. */
async function rawExchange(port, text, done = () => false) {
  const sock = net.connect(port, '127.0.0.1');
  await once(sock, 'connect');
  sock.write(text);
  let buf = '';
  await new Promise((resolve) => {
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (done(buf)) resolve();
    });
    sock.on('close', resolve);
    sock.on('error', resolve);
  });
  sock.destroy();
  return buf;
}

const UPGRADE_HEADERS = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';

test('an Upgrade whose target is an enclave route, or a near-miss spelling of one, is answered 404 here and never forwarded', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const body = '{"model":"m","messages":[]}';
  const targets = [
    ['POST', '/v1/chat/completions'],
    ['POST', '/v1/messages'],
    ['POST', '/v1/responses?x=1'],
    ['OPTIONS', '/v1/chat/completions'],
    ['GET', '/health'],
    ['GET', '/attestation'],
    ['POST', '/V1/chat/completions'],
    ['POST', '/v1/chat/completions/'],
    ['POST', '//v1/chat/completions'],
    ['POST', '/%76%31/chat/completions'],
    ['GET', '/V1/Chat/Completions'],
    ['POST', 'http://api.ppq.ai/v1/chat/completions'],
  ];
  for (const [method, target] of targets) {
    const framing = method === 'POST' ? `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n` : '';
    const answer = await rawExchange(front, `${method} ${target} HTTP/1.1\r\nHost: api.ppq.ai\r\n${UPGRADE_HEADERS}${framing}\r\n${method === 'POST' ? body : ''}`);
    assert.ok(answer.startsWith('HTTP/1.1 404 Not Found\r\n'), `${method} ${target}: ${answer}`);
    assert.ok(answer.endsWith('{"error":"Not Found"}'), `${method} ${target}: ${answer}`);
    assert.equal(pt.inflight(), 0);
  }
  assert.equal(hp.seen.length, 0);
});

test('an Upgrade to any other path is still horse-power\'s, whatever its method', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  for (const [method, target] of [['GET', '/ws/voice'], ['GET', '/v1/models'], ['POST', '/ws/voice']]) {
    const answer = await rawExchange(front, `${method} ${target} HTTP/1.1\r\nHost: api.ppq.ai\r\n${UPGRADE_HEADERS}\r\n`, (b) => b.includes('\r\n\r\n'));
    assert.ok(answer.startsWith('HTTP/1.1 101 Switching Protocols\r\n'), `${method} ${target}: ${answer}`);
    const seen = hp.seen.at(-1);
    assert.deepEqual([seen.upgrade, seen.method, seen.url], [true, method, target]);
  }
  assert.equal(hp.seen.length, 3);
});

test('the forwarded handshake carries no body fields and a Connection the proxy sets; the WebSocket fields pass as sent', async () => {
  const hp = await fakeHp();
  const pt = createPassthrough({ host: 'h', port: hp.port, requestImpl: http.request });
  const front = await enclaveFront(pt);
  const clientFields =
    'Connection: keep-alive, Upgrade, X-Hop\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: voice.v1\r\nX-Hop: 1\r\nX-Ppq-Client: web\r\n';
  for (const method of ['GET', 'POST']) {
    const answer = await rawExchange(
      front,
      `${method} /ws/voice HTTP/1.1\r\nHost: api.ppq.ai\r\n${clientFields}Content-Length: 5\r\nExpect: 100-continue\r\nTrailer: x-usage\r\n\r\nearly`,
      (b) => b.includes('echo:early'),
    );
    // Still a working upgrade: the 101 is relayed and the early bytes follow it.
    assert.ok(answer.startsWith('HTTP/1.1 101 Switching Protocols\r\n'), `${method}: ${answer}`);
    assert.ok(answer.includes('echo:early'), `${method}: ${answer}`);
    const seen = hp.seen.at(-1);
    assert.deepEqual([seen.upgrade, seen.method, seen.url], [true, method, '/ws/voice']);
    assert.equal(seen.headers.connection, 'Upgrade');
    assert.equal(seen.headers.upgrade, 'websocket');
    assert.equal(seen.headers['sec-websocket-version'], '13');
    assert.equal(seen.headers['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==');
    assert.equal(seen.headers['sec-websocket-protocol'], 'voice.v1');
    assert.equal(seen.headers['x-ppq-client'], 'web');
    assert.equal(seen.headers['x-hop'], undefined);
    assert.equal(seen.headers.expect, undefined);
    assert.equal(seen.headers.trailer, undefined);
    assert.equal(seen.headers['transfer-encoding'], undefined);
    // Never the client's length. Node frames a bodiless POST as zero-length itself.
    assert.equal(seen.headers['content-length'], method === 'POST' ? '0' : undefined);
  }
});
