// The in-enclave /ws/transcribe route (mobile-app #47), driven end to end: the
// real server, reached the way nginx reaches the api port (a PROXY header,
// then TLS), against a fake horse-power, a fake Deepgram and a fake Tinfoil
// router behind a fake ATC (the SEV-SNP/Sigstore verifier is swapped,
// fixtures/fakeVerifierRegister.mjs). What is asserted is the privacy contract
// and the billing contract: audio reaches only the provider, horse-power sees
// the auth and byte counts on a session marked as metered, a private session
// is pinned to the attested key or not opened at all, and a sealed client
// never sends or receives anything in the clear after its hello.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { X509Certificate, createCipheriv, createDecipheriv } from 'node:crypto';
import { EhbpRecipient } from '../src/ehbp-server.mjs';
import { TINFOIL_CONFIG_REPO, TINFOIL_HOST } from '../src/tinfoil.mjs';
import { DEEPGRAM_HOST } from '../src/speech.mjs';
import { acceptUpgrade, spkiSha256Hex, wsConnect } from '../src/wsFrames.mjs';
import { SEAL_INFO, TINFOIL_STT_MODEL } from '../src/transcribe.mjs';

const MEASUREMENT = 'c3'.repeat(48);
const CLIENT_IP = '203.0.113.9';

function haveOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'pipe' }); return true; } catch { return false; }
}
const SKIP = !haveOpenssl() && 'openssl not available';
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parse = (buf) => { try { return JSON.parse(buf.toString('utf8')); } catch { return null; } };
const pcm = (bytes) => Buffer.alloc(bytes, 1).toString('base64');

let env;

before(async () => {
  if (SKIP) return;
  const dir = mkdtempSync(join(tmpdir(), 'transcribe-route-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost',
    '-addext', `subjectAltName=DNS:localhost,DNS:${TINFOIL_HOST},DNS:atc.tinfoil.sh,DNS:${DEEPGRAM_HOST}`,
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const creds = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  // The key every fake serves; what a truthful attestation commits the router to.
  const servedPin = spkiSha256Hex(new X509Certificate(creds.cert));

  // Fake horse-power: only the metered control session. `hp.mode` = 'metered' |
  // 'legacy' (an auth_result that says nothing about metering) | 'refuse'.
  const hp = { upgrades: [], sessions: [], mode: 'metered' };
  const hpServer = https.createServer(creds, (req, res) => { res.writeHead(404); res.end(); });
  hpServer.on('upgrade', (req, socket, head) => {
    hp.upgrades.push({ method: req.method, url: req.url, headers: req.headers });
    const conn = acceptUpgrade(req, socket, head);
    if (!conn) return;
    const session = { messages: [], binary: 0, closed: false, conn };
    hp.sessions.push(session);
    conn.on('message', (data, isBinary) => {
      if (isBinary) { session.binary += 1; return; }
      const msg = parse(data);
      session.messages.push(msg);
      if (msg?.type !== 'auth') return;
      if (hp.mode === 'refuse') {
        conn.sendText(JSON.stringify({ type: 'auth_result', success: false, error: 'Insufficient credits', code: 'insufficient_available_balance' }));
        return conn.close();
      }
      const model = msg.model || (msg.provider === 'tinfoil' ? TINFOIL_STT_MODEL : 'nova-3');
      conn.sendText(JSON.stringify({
        type: 'auth_result', success: true,
        ...(hp.mode === 'metered' ? { metered: true, upstream: { provider: msg.provider, model } } : {}),
      }));
    });
    conn.on('close', () => { session.closed = true; });
  });

  // Fake Deepgram: counts audio, answers each frame with an interim and a Finalize with a final.
  const deepgram = { upgrades: [], audioBytes: 0, text: [] };
  const dgServer = https.createServer(creds, (req, res) => { res.writeHead(404); res.end(); });
  dgServer.on('upgrade', (req, socket, head) => {
    deepgram.upgrades.push({ url: req.url, auth: req.headers.authorization });
    const conn = acceptUpgrade(req, socket, head);
    if (!conn) return;
    conn.on('message', (data, isBinary) => {
      if (isBinary) {
        deepgram.audioBytes += data.length;
        return conn.sendText(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'spoken words', confidence: 0.9 }] } }));
      }
      const msg = parse(data);
      deepgram.text.push(msg);
      if (msg?.type === 'Finalize') conn.sendText(JSON.stringify({ type: 'Results', is_final: true, from_finalize: true, channel: { alternatives: [{ transcript: 'spoken words.', confidence: 0.95 }] } }));
    });
  });

  // Fake Tinfoil router: vLLM's native realtime dialect.
  // `router.tlsFp` is the TLS key its attestation document commits it to: the
  // served one by default, another to play an impostor.
  const router = { upgrades: [], messages: [], documents: [], publicKeyHex: 'ab'.repeat(32), tlsFp: servedPin };
  const routerServer = https.createServer(creds, (req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/.well-known/tinfoil-attestation')) {
      router.documents.push(req.url);
      const nonce = new URL(req.url, 'http://x').searchParams.get('nonce');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ nonce, repo: TINFOIL_CONFIG_REPO, digest: MEASUREMENT, measurement: MEASUREMENT, hpkePublicKey: router.publicKeyHex, tlsPublicKeyFingerprint: router.tlsFp }));
    }
    res.writeHead(404);
    res.end();
  });
  routerServer.on('upgrade', (req, socket, head) => {
    router.upgrades.push({ url: req.url, auth: req.headers.authorization });
    const conn = acceptUpgrade(req, socket, head);
    if (!conn) return;
    conn.sendText(JSON.stringify({ type: 'session.created' }));
    conn.on('message', (data) => {
      const msg = parse(data);
      router.messages.push(msg);
      if (msg?.type === 'input_audio_buffer.append') conn.sendText(JSON.stringify({ type: 'transcription.delta', delta: 'private ' }));
      if (msg?.type === 'input_audio_buffer.commit' && msg.final) conn.sendText(JSON.stringify({ type: 'transcription.done', text: 'private words.' }));
    });
  });

  // Fake ATC: the legacy bundle, for clients that still verify one. `atc.cert`
  // is the certificate it names: the served one by default.
  const atc = { requests: 0, cert: creds.cert.toString() };
  const atcServer = https.createServer(creds, (req, res) => {
    req.resume();
    req.on('end', () => {
      atc.requests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        domain: TINFOIL_HOST, digest: MEASUREMENT, vcek: 'VVVV', enclaveCert: atc.cert, sigstoreBundle: {},
        enclaveAttestationReport: { format: 'fake', body: '{}' },
      }));
    });
  });

  const [inboundPort, ppPort, hpPort, orPort, dgPort, routerPort, atcPort] = await Promise.all(
    [freePort(), freePort(), freePort(), freePort(), freePort(), freePort(), freePort()],
  );
  const or = https.createServer(creds, (req, res) => { res.writeHead(404); res.end(); });
  await Promise.all([listen(hpServer, hpPort), listen(or, orPort), listen(dgServer, dgPort), listen(routerServer, routerPort), listen(atcServer, atcPort)]);

  const child = spawn(process.execPath, [
    '--import', fileURLToPath(new URL('./fixtures/fakeVerifierRegister.mjs', import.meta.url)),
    fileURLToPath(new URL('../src/server.mjs', import.meta.url)),
  ], {
    env: {
      ...process.env,
      ENCLAVE_WORKERS: '1', INBOUND_PORT: String(inboundPort), PP_PORT: String(ppPort),
      TLS_KEY_PATH: keyPath, TLS_CERT_PATH: certPath,
      SETTLE_HOST: 'localhost', PASSTHROUGH_HOST: 'localhost', HP_HOST_ALLOW: 'localhost', SETTLE_PORT: String(hpPort),
      OPENROUTER_HOST: 'localhost', OR_PORT: String(orPort),
      OPENROUTER_API_KEY: 'test-key', ENCLAVE_SETTLE_SECRET: 'test-secret',
      TINFOIL_PORT: String(routerPort), TINFOIL_ATC_PORT: String(atcPort), TINFOIL_API_KEY: 'test-tinfoil-key',
      DEEPGRAM_PORT: String(dgPort), DEEPGRAM_API_KEY: 'test-deepgram-key',
      TRANSCRIBE_IN_ENCLAVE: '1',
      NODE_EXTRA_CA_CERTS: certPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = { text: '' };
  child.stdout.on('data', (d) => { logs.text += d; });
  child.stderr.on('data', (d) => { logs.text += d; });
  env = { dir, inboundPort, ppPort, servers: [hpServer, or, dgServer, routerServer, atcServer], child, logs, hp, deepgram, router, atc, servedPin };
  await waitFor(() => /listening \(TLS\)/.test(logs.text) || /worker \d listening/.test(logs.text), 'the server to listen');
  env.hpkeHex = (await waitFor(() => /EHBP HPKE public key: ([0-9a-f]{64})/.exec(logs.text), 'the HPKE key'))[1];
});

after(async () => {
  if (!env) return;
  env.child.kill('SIGKILL');
  for (const s of env.servers) s.closeAllConnections?.();
  await Promise.all(env.servers.map((s) => new Promise((r) => s.close(r))));
  rmSync(env.dir, { recursive: true, force: true });
});

async function waitFor(predicate, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = predicate();
    if (hit) return hit;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}\n${env?.logs.text ?? ''}`);
}

/** A TLS socket to the api port, behind a PROXY header naming CLIENT_IP. */
function apiSocket() {
  return new Promise((resolve, reject) => {
    const raw = net.connect(env.ppPort, '127.0.0.1', () => {
      raw.write(`PROXY TCP4 ${CLIENT_IP} 10.0.0.5 51234 8445\r\n`);
      resolve(raw);
    });
    raw.on('error', reject);
  });
}

/** Open the client WebSocket; collects every message as parsed JSON. */
async function connectClient(path = '/ws/transcribe', headers = {}) {
  const socket = await apiSocket();
  const { conn } = await wsConnect({ port: env.ppPort, servername: 'localhost', path, headers, tlsOptions: { socket, rejectUnauthorized: false } });
  const client = { conn, messages: [], closed: false };
  conn.on('message', (data) => client.messages.push(parse(data)));
  conn.on('close', () => { client.closed = true; });
  client.send = (obj) => conn.sendText(JSON.stringify(obj));
  client.waitForType = (type, opened = (m) => m) => waitFor(() => client.messages.map(opened).find((m) => m?.type === type), `a ${type} message`);
  return client;
}

/** The sealed client, from the contract: HPKE sender to the enclave's key, two exported keys, counter nonces. */
async function sealedClient(hpkeHex) {
  const suite = EhbpRecipient.suite();
  const pk = await suite.DeserializePublicKey(new Uint8Array(Buffer.from(hpkeHex, 'hex')));
  const { encapsulatedSecret, ctx } = await suite.SetupSender(pk, { info: new TextEncoder().encode(SEAL_INFO) });
  const key = async (dir) => Buffer.from(new Uint8Array(await ctx.Export(new TextEncoder().encode(`${SEAL_INFO} ${dir}`), 32)));
  const [c2s, s2c] = [await key('c2s'), await key('s2c')];
  const nonce = (n) => { const b = Buffer.alloc(12); b.writeBigUInt64BE(BigInt(n), 4); return b; };
  let out = 0;
  const opened = new Map();
  return {
    enc: Buffer.from(new Uint8Array(encapsulatedSecret)).toString('hex'),
    seal(obj) {
      const c = createCipheriv('aes-256-gcm', c2s, nonce(out++));
      return { type: 'sealed', d: Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]).toString('base64') };
    },
    /** Open the i-th sealed message the server sent (memoised: each has one counter). */
    openAt(messages, i) {
      if (opened.has(i)) return opened.get(i);
      const msg = messages[i];
      if (msg?.type !== 'sealed') return null;
      const buf = Buffer.from(msg.d, 'base64');
      const d = createDecipheriv('aes-256-gcm', s2c, nonce(i));
      d.setAuthTag(buf.subarray(buf.length - 16));
      const v = JSON.parse(Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8'));
      opened.set(i, v);
      return v;
    },
  };
}

test('/health says the route is served in the enclave', { skip: SKIP }, async () => {
  const body = await new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port: env.inboundPort, path: '/health', rejectUnauthorized: false, agent: false }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(JSON.parse(b)));
    }).on('error', reject);
  });
  assert.deepEqual(body.transcribe, { in_enclave: true, sessions: 0 });
});

test('Deepgram: audio goes to the provider, horse-power gets a metered session with counts only', { skip: SKIP }, async () => {
  const { hp, deepgram } = env;
  const hpBefore = hp.sessions.length;
  const client = await connectClient('/ws/transcribe', { 'x-ppq-client': 'mobile-ios/0.0.9', 'x-query-source': 'ui', 'x-enclave-secret': 'forged', 'x-ppq-enclave-metered': '0' });
  client.send({ type: 'auth', api_key: 'sk-route-test', tool_id: 'stt:ppq-mobile', provider: 'deepgram' });
  await client.waitForType('ready');
  assert.deepEqual(client.messages.slice(0, 2), [{ type: 'auth_result', success: true }, { type: 'ready' }]);

  client.send({ type: 'audio', data: pcm(3200) });
  client.send({ type: 'audio', data: pcm(3200) });
  await waitFor(() => deepgram.audioBytes === 6400, 'Deepgram to receive the audio');
  await client.waitForType('transcript');
  client.send({ type: 'finalize' });
  await client.waitForType('finalized');
  assert.deepEqual(client.messages.filter((m) => m.type === 'transcript').at(-1), { type: 'transcript', text: 'spoken words.', is_final: true, confidence: 0.95 });
  client.send({ type: 'close' });
  await waitFor(() => client.closed, 'the client socket to close');

  // Deepgram: our key, and always opted out of training.
  const dg = deepgram.upgrades.at(-1);
  assert.equal(dg.auth, 'Token test-deepgram-key');
  assert.ok(dg.url.startsWith('/v1/listen?'));
  assert.equal(new URLSearchParams(dg.url.split('?')[1]).get('mip_opt_out'), 'true');

  // horse-power: one control session, marked by the enclave (the client's own
  // attempt at those headers is discarded), carrying the client's attribution
  // and the MAC'd address, and nothing but auth, counts and close.
  assert.equal(hp.sessions.length, hpBefore + 1);
  const up = hp.upgrades.at(-1);
  assert.equal(up.url, '/ws/transcribe');
  assert.equal(up.headers['x-enclave-secret'], 'test-secret');
  assert.equal(up.headers['x-ppq-enclave-metered'], '1');
  assert.equal(up.headers['x-ppq-client'], 'mobile-ios/0.0.9');
  assert.equal(up.headers['x-query-source'], 'ui');
  assert.equal(up.headers['x-ppq-client-ip'], CLIENT_IP);
  assert.match(up.headers['x-ppq-client-ip-mac'], /^[0-9a-f]{64}$/);
  assert.equal(up.headers['sec-websocket-extensions'], undefined);
  const session = hp.sessions.at(-1);
  await waitFor(() => session.closed, 'the control session to close');
  assert.deepEqual(session.messages[0], { type: 'auth', api_key: 'sk-route-test', tool_id: 'stt:ppq-mobile', provider: 'deepgram', mip_opt_out: true });
  assert.deepEqual([...new Set(session.messages.map((m) => m.type))], ['auth', 'meter', 'close']);
  assert.equal(session.messages.filter((m) => m.type === 'meter').reduce((n, m) => n + m.bytes, 0), 6400);
  assert.equal(session.binary, 0);
  assert.ok(!JSON.stringify(session.messages).includes('spoken words'));
});

// Runs before any private session has succeeded: the attestation is cached
// once verified, and this test is about the one the enclave fetches fresh.
test('Tinfoil: a router serving a key the attestation does not name is never spoken to', { skip: SKIP }, async () => {
  const { router, deepgram } = env;
  const routerBefore = router.upgrades.length;
  const dgBefore = deepgram.upgrades.length;
  router.tlsFp = 'ee'.repeat(32);
  try {
    const client = await connectClient();
    client.send({ type: 'auth', api_key: 'sk-private', provider: 'tinfoil' });
    const err = await client.waitForType('error');
    assert.deepEqual(err, { type: 'error', message: 'Private transcription service unavailable' });
    await waitFor(() => client.closed, 'the client socket to close');
    assert.ok(!client.messages.some((m) => m.type === 'ready'));
    // No upgrade reached the router (so neither did the API key), and the
    // session did not fall back to the other provider.
    assert.equal(router.upgrades.length, routerBefore);
    assert.equal(deepgram.upgrades.length, dgBefore);
  } finally {
    router.tlsFp = env.servedPin;
  }
  // A truthful attestation again (the wrong one is dropped on the next
  // mismatch and verified afresh): the next private session works.
  const again = await connectClient();
  again.send({ type: 'auth', api_key: 'sk-private', provider: 'tinfoil' });
  await again.waitForType('ready');
  again.send({ type: 'close' });
  await waitFor(() => again.closed, 'the client socket to close');
});

test('Tinfoil, sealed: pinned to the attested key, the attestation handed to the client, nothing in the clear', { skip: SKIP }, async () => {
  const { router, hp, deepgram } = env;
  const dgBefore = deepgram.upgrades.length;
  const c = await sealedClient(env.hpkeHex);
  const client = await connectClient();
  const open = (i) => c.openAt(client.messages, i);
  const waitSealed = (type) => waitFor(() => client.messages.map((_, i) => open(i)).find((m) => m?.type === type), `a sealed ${type}`);

  client.send({ type: 'hello', v: 1, enc: c.enc });
  const ack = await waitSealed('hello_ack');
  assert.match(ack.n, /^[0-9a-f]{32}$/);
  client.send(c.seal({ type: 'auth', api_key: 'sk-private', provider: 'tinfoil', model: TINFOIL_STT_MODEL, n: ack.n }));
  const ready = await waitSealed('ready');
  // The key the enclave pinned is the served one, and the legacy bundle for it.
  assert.equal(ready.tinfoil.tls_public_key, env.servedPin);
  assert.equal(ready.tinfoil.bundle.domain, TINFOIL_HOST);
  assert.equal(ready.tinfoil.bundle.digest, MEASUREMENT);

  client.send(c.seal({ type: 'audio', data: pcm(3200) }));
  await waitSealed('transcript');
  client.send(c.seal({ type: 'finalize' }));
  await waitSealed('finalized');
  const transcripts = client.messages.map((_, i) => open(i)).filter((m) => m.type === 'transcript');
  assert.deepEqual(transcripts.at(-1), { type: 'transcript', text: 'private words.', is_final: true, confidence: 1 });
  client.send(c.seal({ type: 'close' }));
  await waitFor(() => client.closed, 'the client socket to close');

  // On the wire to the client: sealed frames only.
  assert.ok(client.messages.every((m) => m.type === 'sealed' && Object.keys(m).length === 2));
  assert.ok(!JSON.stringify(client.messages).includes('private words'));

  // The router: our key, the realtime model, the native handshake, the audio.
  const up = router.upgrades.at(-1);
  assert.equal(up.auth, 'Bearer test-tinfoil-key');
  assert.equal(up.url, `/v1/realtime?model=${TINFOIL_STT_MODEL}`);
  assert.deepEqual(router.messages.slice(0, 2), [{ type: 'session.update', model: TINFOIL_STT_MODEL }, { type: 'input_audio_buffer.commit' }]);
  assert.ok(router.messages.some((m) => m.type === 'input_audio_buffer.append' && m.audio === pcm(3200)));
  // Never Deepgram, and horse-power billed Tinfoil from a count.
  assert.equal(deepgram.upgrades.length, dgBefore);
  const session = hp.sessions.at(-1);
  await waitFor(() => session.closed, 'the control session to close');
  assert.equal(session.messages[0].provider, 'tinfoil');
  assert.equal(session.messages.filter((m) => m.type === 'meter').reduce((n, m) => n + m.bytes, 0), 3200);
});

test('a horse-power that does not confirm metering is refused, and no provider is contacted', { skip: SKIP }, async () => {
  const { hp, deepgram } = env;
  const dgBefore = deepgram.upgrades.length;
  hp.mode = 'legacy';
  try {
    const client = await connectClient();
    client.send({ type: 'auth', api_key: 'sk-route-test' });
    assert.deepEqual(await client.waitForType('error'), { type: 'error', message: 'Transcription service error' });
    await waitFor(() => client.closed, 'the client socket to close');
    assert.equal(deepgram.upgrades.length, dgBefore);
  } finally {
    hp.mode = 'metered';
  }
});

test('a refused auth reaches the client with horse-power\'s code', { skip: SKIP }, async () => {
  env.hp.mode = 'refuse';
  try {
    const client = await connectClient();
    client.send({ type: 'auth', api_key: 'sk-route-test' });
    assert.deepEqual(await client.waitForType('auth_result'), { type: 'auth_result', success: false, error: 'Insufficient credits', code: 'insufficient_available_balance' });
    await waitFor(() => client.closed, 'the client socket to close');
  } finally {
    env.hp.mode = 'metered';
  }
});

test('a near-miss spelling of the route is refused in the enclave and never reaches horse-power', { skip: SKIP }, async () => {
  const before = env.hp.upgrades.length;
  for (const path of ['/WS/Transcribe', '/ws/transcribe/', '//ws/transcribe']) {
    const socket = await apiSocket();
    await assert.rejects(
      wsConnect({ port: env.ppPort, servername: 'localhost', path, tlsOptions: { socket, rejectUnauthorized: false } }),
      (e) => e.code === 'REFUSED' && e.status === 404,
      path,
    );
  }
  assert.equal(env.hp.upgrades.length, before);
});

test('with the route on, an absolute-form spelling of it keeps its 404; any other absolute-form Upgrade is a 400', { skip: SKIP }, async () => {
  const before = env.hp.upgrades.length;
  for (const [path, status] of [
    ['http://localhost/ws/transcribe', 404],
    ['http://other-host.example/WS/Transcribe/', 404],
    ['http://other-host.example/ws/voice', 400],
    ['http://user:pass@other-host.example/ws/voice', 400],
  ]) {
    const socket = await apiSocket();
    await assert.rejects(
      wsConnect({ port: env.ppPort, servername: 'localhost', path, tlsOptions: { socket, rejectUnauthorized: false } }),
      (e) => e.code === 'REFUSED' && e.status === status,
      path,
    );
  }
  assert.equal(env.hp.upgrades.length, before);
});

test('an Upgrade that does not arrive through the api port is dropped', { skip: SKIP }, async () => {
  const before = env.hp.upgrades.length;
  await assert.rejects(wsConnect({ port: env.inboundPort, servername: 'localhost', path: '/ws/transcribe', tlsOptions: { rejectUnauthorized: false } }));
  assert.equal(env.hp.upgrades.length, before);
});

// ─── every other Upgrade on the api port ────────────────────────────────────

/** One raw request over TLS on the api port; resolves with the whole answer once the server closes. */
async function apiExchange(text) {
  const raw = await apiSocket();
  const sock = tls.connect({ socket: raw, servername: 'localhost', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
  let buf = '';
  sock.on('data', (d) => { buf += d.toString('utf8'); });
  const closed = new Promise((resolve) => { sock.on('close', resolve); sock.on('error', resolve); });
  sock.on('secureConnect', () => sock.write(text));
  await Promise.race([closed, sleep(5_000)]);
  sock.destroy();
  return buf;
}

const UPGRADE_HEADERS = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';

test('an Upgrade whose target is one of the enclave\'s own routes, or a near-miss spelling of one, is answered 404 in the enclave and never reaches horse-power', { skip: SKIP }, async () => {
  const before = env.hp.upgrades.length;
  const body = '{"model":"m","messages":[]}';
  for (const [method, target] of [
    ['POST', '/v1/chat/completions'],
    ['POST', '/v1/messages'],
    ['GET', '/health'],
    ['POST', '/V1/chat/completions'],
    ['POST', '/v1/chat/completions/'],
    ['GET', '//v1/chat/completions'],
  ]) {
    const framing = method === 'POST' ? `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n` : '';
    const answer = await apiExchange(`${method} ${target} HTTP/1.1\r\nHost: localhost\r\n${UPGRADE_HEADERS}${framing}\r\n${method === 'POST' ? body : ''}`);
    assert.ok(answer.startsWith('HTTP/1.1 404 Not Found\r\n'), `${method} ${target}: ${answer}`);
    assert.ok(answer.endsWith('{"error":"Not Found"}'), `${method} ${target}: ${answer}`);
  }
  assert.equal(env.hp.upgrades.length, before);
});

test('an Upgrade to a horse-power route is still proxied end to end, on a handshake without body fields', { skip: SKIP }, async () => {
  const { hp } = env;
  const before = hp.upgrades.length;
  const client = await connectClient('/ws/voice?model=x', { 'x-ppq-client': 'web', 'content-length': '5', expect: '100-continue', trailer: 'x-usage' });
  // A real WebSocket through the proxy: horse-power completed the client's own handshake, and frames flow both ways.
  client.send({ type: 'auth', api_key: 'sk-voice-test', provider: 'deepgram' });
  assert.equal((await client.waitForType('auth_result')).success, true);
  assert.equal(hp.upgrades.length, before + 1);
  const up = hp.upgrades.at(-1);
  assert.deepEqual([up.method, up.url], ['GET', '/ws/voice?model=x']);
  assert.equal(up.headers.connection, 'Upgrade');
  assert.equal(up.headers.upgrade, 'websocket');
  assert.equal(up.headers['sec-websocket-version'], '13');
  assert.match(up.headers['sec-websocket-key'], /^[A-Za-z0-9+/]{22}==$/);
  assert.equal(up.headers['x-ppq-client'], 'web');
  assert.equal(up.headers['x-ppq-client-ip'], CLIENT_IP);
  // Not the enclave's control session: the pair that marks one is absent.
  assert.equal(up.headers['x-ppq-enclave-metered'], undefined);
  for (const name of ['content-length', 'expect', 'trailer', 'transfer-encoding']) assert.equal(up.headers[name], undefined, name);
  const session = hp.sessions.at(-1);
  assert.equal(session.messages[0].api_key, 'sk-voice-test');
  client.conn.close();
  await waitFor(() => session.closed, 'the proxied session to close');
});

test('the control handshake to horse-power carries no body fields', { skip: SKIP }, async () => {
  const { hp } = env;
  const before = hp.upgrades.length;
  const client = await connectClient('/ws/transcribe', { 'x-ppq-client': 'mobile-ios/0.0.9', 'content-length': '5', expect: '100-continue', trailer: 'x-usage' });
  client.send({ type: 'auth', api_key: 'sk-route-test', provider: 'deepgram' });
  await client.waitForType('ready');
  client.send({ type: 'close' });
  await waitFor(() => client.closed, 'the client socket to close');
  assert.equal(hp.upgrades.length, before + 1);
  const up = hp.upgrades.at(-1);
  assert.equal(up.url, '/ws/transcribe');
  assert.equal(up.headers['x-ppq-enclave-metered'], '1');
  assert.equal(up.headers['x-ppq-client'], 'mobile-ios/0.0.9');
  for (const name of ['content-length', 'expect', 'trailer', 'transfer-encoding']) assert.equal(up.headers[name], undefined, name);
});
