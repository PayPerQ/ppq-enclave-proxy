import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { EhbpRecipient } from '../src/ehbp-server.mjs';
import {
  METERED_HEADER,
  ENCLAVE_SECRET_HEADER,
  MAX_METER_BYTES,
  SEAL_INFO,
  TINFOIL_STT_MODEL,
  connectPinnedTinfoil,
  controlHeaders,
  createSealedChannel,
  createTinfoilDialect,
  createTranscriptionSession,
  deepgramListenPath,
  mapDeepgramMessage,
  openSealedChannel,
  parseProvider,
  tinfoilRealtimePath,
  transcribeUpgradeDecision,
  upgradeDecision,
} from '../src/transcribe.mjs';
import { ENCLAVE_ROUTES, routeDecision } from '../src/passthrough.mjs';

// The session is a state machine over three connections. Each is replaced by
// an in-memory fake with the wsFrames connection's surface, so every test
// states exactly what each party was sent.

function fakeConn() {
  const em = new EventEmitter();
  let open = true;
  const conn = {
    sent: [],
    binary: [],
    on: (e, fn) => (em.on(e, fn), conn),
    isOpen: () => open,
    sendText(t) {
      if (!open) return false;
      conn.sent.push(JSON.parse(t));
      return true;
    },
    sendBinary(b) {
      if (!open) return false;
      conn.binary.push(Buffer.from(b));
      return true;
    },
    close() {
      if (!open) return;
      open = false;
      em.emit('close', 1000, true);
    },
    terminate() {
      conn.close();
    },
    // Test side: the peer speaks.
    receive: (obj) => em.emit('message', Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)), false),
    receiveBinary: (buf) => em.emit('message', buf, true),
    drop() {
      open = false;
      em.emit('close', 1006, false);
    },
  };
  return conn;
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** Let the session's promise chain (its message queue, the injected connects) settle. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await tick();
};
const types = (conn) => conn.sent.map((m) => m.type);
const pcm = (bytes) => Buffer.alloc(bytes, 1).toString('base64');

const BUNDLE = { domain: 'inference.tinfoil.sh', digest: 'd', vcek: 'v', enclaveCert: 'c' };
const PIN = 'ab'.repeat(32);

function harness({ recipient = null, limits = {}, control: controlOpt, deepgramFails = false, tinfoilFails = false } = {}) {
  const client = fakeConn();
  const control = fakeConn();
  const deepgram = fakeConn();
  const tinfoil = fakeConn();
  const calls = { control: 0, deepgram: [], tinfoil: 0 };
  const ended = [];
  const session = createTranscriptionSession({
    client,
    recipient,
    connectControl: async () => {
      calls.control += 1;
      if (controlOpt === 'unreachable') throw Object.assign(new Error('x'), { code: 'CONNECT' });
      if (controlOpt === 'stalled') return new Promise(() => {});
      return control;
    },
    connectDeepgram: async (a) => {
      calls.deepgram.push(a);
      if (deepgramFails) throw Object.assign(new Error('x'), { code: 'REFUSED' });
      return deepgram;
    },
    connectTinfoil: async () => {
      calls.tinfoil += 1;
      if (tinfoilFails) throw Object.assign(new Error('x'), { code: 'PIN_MISMATCH' });
      return { conn: tinfoil, bundle: BUNDLE, tlsPublicKey: PIN };
    },
    onEnd: (s) => ended.push(s),
    // The finalize bound is far beyond any test's lifetime, so "not finalized
    // yet" never depends on how fast the loop turns; the one test of the bound
    // itself sets a short one and waits for its effect.
    limits: { meterFlushMs: 5, finalizeTimeoutMs: 60_000, deepgramKeepAliveMs: 60_000, authTimeoutMs: 1000, idleTimeoutMs: 1000, providerReadyTimeoutMs: 40, ...limits },
  });
  return { session, client, control, deepgram, tinfoil, calls, ended };
}

/** Drive a session to `ready` on the named provider. */
async function ready(h, provider = 'deepgram', model) {
  h.client.receive({ type: 'auth', api_key: 'sk-test', provider, ...(model ? { model } : {}) });
  await settle();
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider, model: model || (provider === 'tinfoil' ? TINFOIL_STT_MODEL : 'nova-3') } });
  await settle();
  if (provider === 'tinfoil') {
    h.tinfoil.receive({ type: 'session.created' });
    await settle();
  }
}

// ─── the route decision ─────────────────────────────────────────────────────

test('only the route as typed is served; a near-miss spelling is refused, never proxied', () => {
  assert.equal(transcribeUpgradeDecision('/ws/transcribe', true), 'serve');
  assert.equal(transcribeUpgradeDecision('/ws/transcribe?x=1', true), 'serve');
  for (const spelling of ['/WS/Transcribe', '/ws/transcribe/', '//ws/transcribe', '/ws/%74ranscribe', '/a/../ws/transcribe', 'http://api.ppq.ai/ws/transcribe']) {
    assert.equal(transcribeUpgradeDecision(spelling, true), 'refuse', spelling);
  }
  assert.equal(transcribeUpgradeDecision('/ws/voice', true), 'proxy');
  assert.equal(transcribeUpgradeDecision('/', true), 'proxy');
});

test('with the route off every Upgrade is proxied, exactly as before', () => {
  for (const url of ['/ws/transcribe', '/WS/Transcribe', '/ws/voice']) {
    assert.equal(transcribeUpgradeDecision(url, false), 'proxy', url);
  }
});

test('an Upgrade gets the route decision an ordinary request gets: the enclave\'s routes and their near-misses are refused', () => {
  for (const on of [true, false]) {
    // Every route the enclave serves, on each method it serves it on.
    for (const [path, methods] of Object.entries(ENCLAVE_ROUTES)) {
      for (const method of [...methods, 'OPTIONS']) {
        assert.equal(routeDecision(method, path), 'enclave');
        assert.equal(upgradeDecision(method, path, on), 'refuse', `${method} ${path}`);
        assert.equal(upgradeDecision(method, `${path}?stream=1`, on), 'refuse', `${method} ${path}?`);
      }
      // A near-miss spelling, on any method.
      for (const spelling of [path.toUpperCase(), `${path}/`, `/${path}`, `http://api.ppq.ai${path}`]) {
        for (const method of ['GET', 'POST', 'PUT']) {
          assert.equal(upgradeDecision(method, spelling, on), 'refuse', `${method} ${spelling}`);
        }
      }
    }
    assert.equal(upgradeDecision('POST', '/%76%31/chat/completions', on), 'refuse');
    assert.equal(upgradeDecision('POST', '/v1/chat/./completions', on), 'refuse');
    // Everything else is horse-power's, as it was.
    for (const [method, url] of [['GET', '/ws/voice'], ['GET', '/ws/voice?model=x'], ['GET', '/'], ['GET', '/v1/models'], ['POST', '/ws/voice'], ['GET', '/v1/messages/batches']]) {
      assert.equal(upgradeDecision(method, url, on), 'proxy', `${method} ${url}`);
    }
    // A method the route is not served on is proxied by requestRouter, and so here.
    assert.equal(routeDecision('GET', '/v1/chat/completions'), 'proxy');
    assert.equal(upgradeDecision('GET', '/v1/chat/completions', on), 'proxy');
  }
});

test('the transcription verdict comes first and is unchanged by the route decision', () => {
  const urls = [
    '/ws/transcribe', '/ws/transcribe?x=1', '/WS/Transcribe', '/ws/transcribe/', '//ws/transcribe', '/ws/%74ranscribe',
    '/a/../ws/transcribe', '/ws/voice', '/',
  ];
  for (const on of [true, false]) {
    for (const url of urls) {
      for (const method of ['GET', 'POST']) {
        assert.equal(upgradeDecision(method, url, on), transcribeUpgradeDecision(url, on), `${method} ${url} ${on}`);
      }
    }
  }
  assert.equal(upgradeDecision('GET', '/ws/transcribe', true), 'serve');
  assert.equal(upgradeDecision('GET', '/WS/Transcribe', true), 'refuse');
  assert.equal(upgradeDecision('GET', '/ws/transcribe', false), 'proxy');
  // A request-target that is not origin-form keeps routeDecision's own verdict,
  // unless it spells a route that is refused first.
  for (const on of [true, false]) {
    assert.equal(upgradeDecision('GET', 'http://other.example/ws/voice', on), 'bad-target');
    assert.equal(upgradeDecision('OPTIONS', '*', on), 'bad-target');
    assert.equal(upgradeDecision('POST', 'http://api.ppq.ai/v1/chat/completions', on), 'refuse');
  }
  assert.equal(upgradeDecision('GET', 'http://api.ppq.ai/ws/transcribe', true), 'refuse');
  // With the route off that spelling is no route of ours, only a target that is not origin-form.
  assert.equal(upgradeDecision('GET', 'http://api.ppq.ai/ws/transcribe', false), 'bad-target');
  assert.equal(upgradeDecision('GET', '/WS/Transcribe', false), 'proxy');
});

// ─── pure helpers ───────────────────────────────────────────────────────────

test('the Deepgram URL always opts out of training and never carries an unshaped model', () => {
  const q = new URLSearchParams(deepgramListenPath({ model: 'nova-3-medical' }).split('?')[1]);
  assert.equal(q.get('model'), 'nova-3-medical');
  assert.equal(q.get('mip_opt_out'), 'true');
  assert.equal(q.get('encoding'), 'linear16');
  assert.equal(q.get('sample_rate'), '16000');
  assert.equal(q.get('language'), 'multi');
  assert.ok(deepgramListenPath().startsWith('/v1/listen?'));
  const hostile = new URLSearchParams(deepgramListenPath({ model: 'x&mip_opt_out=false' }).split('?')[1]);
  assert.equal(hostile.get('model'), 'nova-3');
  assert.deepEqual(hostile.getAll('mip_opt_out'), ['true']);
});

test('the Tinfoil path names the one realtime model', () => {
  assert.equal(tinfoilRealtimePath(), '/v1/realtime?model=voxtral-mini-4b-realtime');
});

test('parseProvider defaults to Deepgram, as horse-power does', () => {
  assert.equal(parseProvider('tinfoil'), 'tinfoil');
  for (const v of [undefined, null, 'deepgram', 'TINFOIL', { $ne: 1 }, 7]) assert.equal(parseProvider(v), 'deepgram');
});

test('control headers mark the session as metered and drop the client\'s handshake and any forged marker', () => {
  const out = controlHeaders(
    {
      host: 'backend.ppq.ai',
      'x-ppq-client': 'mobile-ios/0.0.9',
      'x-query-source': 'ui',
      'x-ppq-client-ip': '203.0.113.7',
      'x-ppq-client-ip-mac': 'mac',
      'sec-websocket-key': 'k',
      'sec-websocket-extensions': 'permessage-deflate',
      'sec-websocket-version': '13',
      connection: 'Upgrade',
      upgrade: 'websocket',
      // The control handshake has no body: nothing that describes one.
      'content-length': '34',
      expect: '100-continue',
      trailer: 'x-usage',
      [METERED_HEADER]: '0',
      [ENCLAVE_SECRET_HEADER]: 'forged',
    },
    's3cret',
  );
  assert.deepEqual(out, {
    host: 'backend.ppq.ai',
    'x-ppq-client': 'mobile-ios/0.0.9',
    'x-query-source': 'ui',
    'x-ppq-client-ip': '203.0.113.7',
    'x-ppq-client-ip-mac': 'mac',
    [ENCLAVE_SECRET_HEADER]: 's3cret',
    [METERED_HEADER]: '1',
  });
});

test('Deepgram messages map to the client protocol', () => {
  const results = (over) => ({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'hello', confidence: 0.9, words: [{ word: 'hello' }] }] }, ...over });
  assert.deepEqual(mapDeepgramMessage(results()), {
    send: [{ type: 'transcript', text: 'hello', is_final: false, confidence: 0.9, words: [{ word: 'hello' }] }],
    finalizes: false,
  });
  // An ordinary final segment is relayed and acknowledges nothing: it may
  // have been in flight before the flush was asked for.
  assert.equal(mapDeepgramMessage(results({ is_final: true })).finalizes, false);
  assert.equal(mapDeepgramMessage(results({ is_final: true, from_finalize: true })).finalizes, true);
  // An empty flush result still completes a pending finalize, and sends nothing.
  assert.deepEqual(mapDeepgramMessage({ type: 'Results', is_final: true, from_finalize: true, channel: { alternatives: [{ transcript: '' }] } }), { send: [], finalizes: true });
  assert.deepEqual(mapDeepgramMessage({ type: 'SpeechStarted' }).send, [{ type: 'speech_started' }]);
  assert.deepEqual(mapDeepgramMessage({ type: 'UtteranceEnd' }).send, [{ type: 'speech_ended' }]);
  assert.deepEqual(mapDeepgramMessage({ type: 'Metadata' }), { send: [], finalizes: true });
  assert.deepEqual(mapDeepgramMessage(null), { send: [], finalizes: false });
});

test('the Tinfoil dialect accumulates deltas and takes the final text from transcription.done', () => {
  const d = createTinfoilDialect();
  assert.deepEqual(d.handshake(), [{ type: 'session.update', model: TINFOIL_STT_MODEL }, { type: 'input_audio_buffer.commit' }]);
  assert.deepEqual(d.finalize(), { type: 'input_audio_buffer.commit', final: true });
  assert.deepEqual(d.audio('AAAA'), { type: 'input_audio_buffer.append', audio: 'AAAA' });
  assert.equal(d.map({ type: 'session.created' }).created, true);
  assert.deepEqual(d.map({ type: 'transcription.delta', delta: 'hel' }).send, [{ type: 'transcript', text: 'hel', is_final: false, confidence: 1 }]);
  assert.deepEqual(d.map({ type: 'transcription.delta', delta: 'lo' }).send, [{ type: 'transcript', text: 'hello', is_final: false, confidence: 1 }]);
  const done = d.map({ type: 'transcription.done', text: 'Hello.' });
  assert.deepEqual(done.send, [{ type: 'transcript', text: 'Hello.', is_final: true, confidence: 1 }]);
  assert.equal(done.finalizes, true);
  // The interim was reset by the final.
  assert.deepEqual(d.map({ type: 'transcription.delta', delta: 'x' }).send[0].text, 'x');
  assert.equal(d.map({ type: 'error', error: { message: 'boom' } }).failed, true);
});

// ─── the pinned connect ─────────────────────────────────────────────────────

test('connectPinnedTinfoil pins to the attested key and re-verifies once on a mismatch', async () => {
  const mismatch = () => Promise.reject(Object.assign(new Error('pin'), { code: 'PIN_MISMATCH' }));
  const attestorWith = (pins) => {
    const a = { gets: 0, invalidated: 0, get: async () => ({ tlsPublicKeyFingerprint: pins[Math.min(a.gets++, pins.length - 1)] }), invalidate: () => (a.invalidated += 1) };
    return a;
  };

  // Straight through: the pin handed to the socket is the attested one.
  let a = attestorWith([PIN]);
  const seen = [];
  const ok = await connectPinnedTinfoil({ attestor: a, connect: async (pin) => (seen.push(pin), { conn: 'c' }) });
  assert.deepEqual(ok, { conn: 'c', bundle: undefined, tlsPublicKey: PIN });
  assert.deepEqual(seen, [PIN]);
  // The legacy bundle is asked for by the pinned key; a failure to get one costs nothing.
  const asked = [];
  const withBundle = await connectPinnedTinfoil({ attestor: attestorWith([PIN]), connect: async () => ({ conn: 'c' }), legacyBundle: async (pin) => (asked.push(pin), BUNDLE) });
  assert.deepEqual(withBundle, { conn: 'c', bundle: BUNDLE, tlsPublicKey: PIN });
  assert.deepEqual(asked, [PIN]);
  const noBundle = await connectPinnedTinfoil({ attestor: attestorWith([PIN]), connect: async () => ({ conn: 'c' }), legacyBundle: async () => { throw new Error('atc down'); } });
  assert.equal(noBundle.bundle, undefined);

  // The router restarted with a new key: one re-verification, then connected to the NEW attested key.
  const NEW = 'cd'.repeat(32);
  a = attestorWith([PIN, NEW]);
  const r = await connectPinnedTinfoil({ attestor: a, connect: (pin) => (pin === NEW ? Promise.resolve({ conn: 'c2' }) : mismatch()) });
  assert.equal(r.tlsPublicKey, NEW);
  assert.equal(a.invalidated, 1);

  // Still the wrong key after re-verifying: not the attested router. No third try.
  a = attestorWith([PIN]);
  let tries = 0;
  await assert.rejects(connectPinnedTinfoil({ attestor: a, connect: () => ((tries += 1), mismatch()) }), (e) => e.code === 'PIN_MISMATCH');
  assert.equal(tries, 2);

  // Any other failure is not retried, and an attestation with no TLS key never opens a socket.
  tries = 0;
  await assert.rejects(connectPinnedTinfoil({ attestor: attestorWith([PIN]), connect: () => ((tries += 1), Promise.reject(Object.assign(new Error('x'), { code: 'REFUSED' }))) }), (e) => e.code === 'REFUSED');
  assert.equal(tries, 1);
  await assert.rejects(connectPinnedTinfoil({ attestor: attestorWith(['']), connect: () => assert.fail('must not connect') }), (e) => e.code === 'NO_PIN');
});

// ─── the sealed channel ─────────────────────────────────────────────────────

/**
 * The CLIENT half, written here from the contract alone (HPKE sender context,
 * two exported keys, counter nonces) and not from the module's own helper, so
 * a change that breaks the wire format fails against it.
 */
async function sealedClient(recipient) {
  const { encapsulatedSecret, ctx } = await recipient.suite.SetupSender(recipient.publicKey, { info: new TextEncoder().encode(SEAL_INFO) });
  const key = async (dir) => Buffer.from(new Uint8Array(await ctx.Export(new TextEncoder().encode(`${SEAL_INFO} ${dir}`), 32)));
  const c2s = await key('c2s');
  const s2c = await key('s2c');
  const nonce = (n) => {
    const b = Buffer.alloc(12);
    b.writeBigUInt64BE(BigInt(n), 4);
    return b;
  };
  let out = 0;
  let inn = 0;
  return {
    enc: Buffer.from(new Uint8Array(encapsulatedSecret)).toString('hex'),
    seal(obj) {
      const c = createCipheriv('aes-256-gcm', c2s, nonce(out++));
      const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]);
      return { type: 'sealed', d: ct.toString('base64') };
    },
    open(msg) {
      assert.equal(msg.type, 'sealed');
      const buf = Buffer.from(msg.d, 'base64');
      const d = createDecipheriv('aes-256-gcm', s2c, nonce(inn++));
      d.setAuthTag(buf.subarray(buf.length - 16));
      return JSON.parse(Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8'));
    },
  };
}

test('a sealed channel opens what the client sealed, in order, and nothing else', async () => {
  const recipient = await EhbpRecipient.generate();
  const c = await sealedClient(recipient);
  const ch = await openSealedChannel(recipient, c.enc);

  assert.equal(ch.open(c.seal({ a: 1 }).d), '{"a":1}');
  assert.equal(ch.open(c.seal({ a: 2 }).d), '{"a":2}');
  assert.deepEqual(c.open({ type: 'sealed', d: ch.seal('{"b":1}') }), { b: 1 });
  assert.deepEqual(c.open({ type: 'sealed', d: ch.seal('{"b":2}') }), { b: 2 });

  // A replayed frame (the counter has moved on), a flipped bit, and a
  // frame sealed in the other direction's key all fail to authenticate.
  const third = c.seal({ a: 3 }).d;
  assert.equal(ch.open(third), '{"a":3}');
  assert.throws(() => ch.open(third));
  const flipped = Buffer.from(c.seal({ a: 4 }).d, 'base64');
  flipped[0] ^= 1;
  assert.throws(() => ch.open(flipped.toString('base64')));
  assert.throws(() => ch.open(ch.seal('{"x":1}')));
  for (const junk of ['', 'not base64!', 'AAAA', 7, null]) assert.throws(() => ch.open(junk));
});

test('a failed open does not advance the counter', () => {
  const key = Buffer.alloc(32, 9);
  const a = createSealedChannel({ openKey: key, sealKey: key });
  const b = createSealedChannel({ openKey: key, sealKey: key });
  const first = a.seal('one');
  assert.throws(() => b.open('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'));
  assert.equal(b.open(first), 'one');
});

test('the hello is refused for a key that is not 32 bytes of lowercase hex, or for another recipient', async () => {
  const recipient = await EhbpRecipient.generate();
  for (const enc of ['', 'zz', 'AB'.repeat(32), 'ab'.repeat(31), 7, null]) {
    await assert.rejects(openSealedChannel(recipient, enc));
  }
  // An encapsulation to a DIFFERENT enclave key yields keys that open nothing.
  const other = await EhbpRecipient.generate();
  const c = await sealedClient(other);
  const ch = await openSealedChannel(recipient, c.enc).catch(() => null);
  if (ch) assert.throws(() => ch.open(c.seal({ a: 1 }).d));
});

// ─── the session ────────────────────────────────────────────────────────────

test('Deepgram session: horse-power gets the auth and byte counts, the provider gets the audio, the client gets transcripts', async () => {
  const h = harness();
  h.client.receive({ type: 'auth', api_key: 'sk-test', tool_id: 'stt:ppq-mobile', model: 'nova-3', mip_opt_out: false, extra: 'dropped', provider: 'deepgram' });
  await settle();
  assert.equal(h.calls.control, 1);
  // Only the fields horse-power reads, and always opted out of training.
  assert.deepEqual(h.control.sent, [{ type: 'auth', api_key: 'sk-test', tool_id: 'stt:ppq-mobile', provider: 'deepgram', model: 'nova-3', mip_opt_out: true }]);
  // No provider is touched until horse-power has admitted the session.
  assert.deepEqual(h.calls.deepgram, []);

  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'deepgram', model: 'nova-3' } });
  await settle();
  assert.deepEqual(h.calls.deepgram, [{ model: 'nova-3' }]);
  // The client sees an ordinary auth_result: nothing about the control session.
  assert.deepEqual(h.client.sent, [{ type: 'auth_result', success: true }, { type: 'ready' }]);

  h.client.receive({ type: 'audio', data: pcm(3200) });
  h.client.receive({ type: 'audio', data: pcm(1600) });
  await settle();
  assert.deepEqual(h.deepgram.binary.map((b) => b.length), [3200, 1600]);
  await tick(20);
  // Counts only, coalesced: 4800 bytes in one message, and no audio message.
  assert.deepEqual(h.control.sent.slice(1), [{ type: 'meter', bytes: 4800 }]);

  h.deepgram.receive({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'hi', confidence: 0.8 }] } });
  assert.deepEqual(h.client.sent.at(-1), { type: 'transcript', text: 'hi', is_final: false, confidence: 0.8 });

  h.client.receive({ type: 'finalize' });
  await settle();
  assert.deepEqual(h.deepgram.sent, [{ type: 'Finalize' }]);
  assert.notEqual(h.client.sent.at(-1).type, 'finalized');
  // A final segment that was already on its way is relayed, not taken as the flush.
  h.deepgram.receive({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'hi', confidence: 0.9 }] } });
  assert.equal(h.client.sent.at(-1).type, 'transcript');
  h.deepgram.receive({ type: 'Results', is_final: true, from_finalize: true, channel: { alternatives: [{ transcript: 'there', confidence: 0.9 }] } });
  assert.deepEqual(types(h.client).slice(-2), ['transcript', 'finalized']);

  h.client.receive({ type: 'audio', data: pcm(800) });
  h.client.receive({ type: 'close' });
  await settle();
  // What was sent to the provider is reported before the session closes.
  assert.deepEqual(h.control.sent.slice(-2), [{ type: 'meter', bytes: 800 }, { type: 'close' }]);
  assert.equal(h.control.isOpen(), false);
  assert.equal(h.deepgram.isOpen(), false);
  assert.equal(h.client.isOpen(), false);
  assert.deepEqual(h.ended, [{ reason: 'client_close', provider: 'deepgram', audio_bytes: 5600, sealed: false }]);
  // horse-power was never sent audio or text.
  assert.ok(h.control.sent.every((m) => ['auth', 'meter', 'close'].includes(m.type)));
  assert.equal(h.control.binary.length, 0);
});

test('a horse-power that does not confirm a metered session is refused: nothing is served unbilled', async () => {
  for (const answer of [
    { type: 'auth_result', success: true }, // a horse-power that predates the mode
    { type: 'auth_result', success: true, metered: false, upstream: { provider: 'deepgram', model: 'nova-3' } },
    { type: 'auth_result', success: true, metered: true, upstream: { provider: 'tinfoil', model: TINFOIL_STT_MODEL } }, // billing another provider
  ]) {
    const h = harness();
    h.client.receive({ type: 'auth', api_key: 'sk-test' });
    await settle();
    h.control.receive(answer);
    await settle();
    assert.deepEqual(h.client.sent, [{ type: 'error', message: 'Transcription service error' }]);
    assert.deepEqual(h.calls.deepgram, []);
    assert.equal(h.calls.tinfoil, 0);
    assert.equal(h.client.isOpen(), false);
    assert.equal(h.ended[0].reason, 'not_metered');
  }
});

test('a refused auth is relayed with horse-power\'s code, and no provider is opened', async () => {
  const h = harness();
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  await settle();
  h.control.receive({ type: 'auth_result', success: false, error: 'Insufficient credits', code: 'insufficient_available_balance', internal: 'not relayed' });
  await settle();
  assert.deepEqual(h.client.sent, [{ type: 'auth_result', success: false, error: 'Insufficient credits', code: 'insufficient_available_balance' }]);
  assert.equal(h.client.isOpen(), false);
  assert.deepEqual(h.calls.deepgram, []);
});

test('a malformed auth never reaches horse-power', async () => {
  for (const api_key of [undefined, '', '   ', { $ne: null }, 'x'.repeat(600)]) {
    const h = harness();
    h.client.receive({ type: 'auth', api_key });
    await settle();
    assert.deepEqual(h.client.sent, [{ type: 'auth_result', success: false, error: 'API key required' }]);
    assert.deepEqual(h.control.sent, []);
    assert.equal(h.client.isOpen(), false);
  }
});

test('anything before auth is refused, as horse-power refuses it', async () => {
  const h = harness();
  h.client.receive({ type: 'audio', data: pcm(100) });
  await settle();
  assert.deepEqual(h.client.sent, [{ type: 'error', message: 'Authentication required' }]);
  assert.equal(h.client.isOpen(), false);
  assert.deepEqual(h.control.sent.filter((m) => m.type === 'meter'), []);
});

test('audio is forwarded and metered only once the provider is ready, and only if it is audio', async () => {
  const h = harness();
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  await settle();
  // Racing the auth answer: dropped, not an error.
  h.client.receive({ type: 'audio', data: pcm(100) });
  await settle();
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'deepgram', model: 'nova-3' } });
  await settle();
  for (const data of [undefined, '', 7, 'not base64!', '====', pcm(300 * 1024)]) h.client.receive({ type: 'audio', data });
  h.client.receiveBinary(Buffer.alloc(10));
  await settle();
  await tick(20);
  assert.equal(h.deepgram.binary.length, 0);
  assert.deepEqual(h.control.sent.filter((m) => m.type === 'meter'), []);
  // A binary frame is not this protocol; the session carries on.
  assert.deepEqual(h.client.sent.at(-1), { type: 'error', message: 'Invalid message format' });
  h.client.receive({ type: 'audio', data: pcm(160) });
  await settle();
  assert.equal(h.deepgram.binary.length, 1);
});

test('a large backlog is reported in messages horse-power will accept', async () => {
  const h = harness({ limits: { meterFlushMs: 1000 } });
  await ready(h);
  const frame = pcm(200 * 1024);
  // In turns, as a socket delivers them: twelve at once is over the queue bound.
  for (let i = 0; i < 12; i++) {
    h.client.receive({ type: 'audio', data: frame });
    await settle();
  }
  h.client.receive({ type: 'close' });
  await settle();
  const meters = h.control.sent.filter((m) => m.type === 'meter').map((m) => m.bytes);
  assert.ok(meters.every((b) => Number.isInteger(b) && b > 0 && b <= MAX_METER_BYTES));
  assert.equal(meters.reduce((a, b) => a + b, 0), 12 * 200 * 1024);
});

test('horse-power ending the session (budget, key, account) is relayed and ends it', async () => {
  const h = harness();
  await ready(h);
  h.client.receive({ type: 'audio', data: pcm(3200) });
  await settle();
  h.control.receive({ type: 'error', code: 'session_budget_exceeded', message: 'Session budget exceeded' });
  h.control.drop();
  await settle();
  assert.deepEqual(h.client.sent.at(-1), { type: 'error', message: 'Session budget exceeded', code: 'session_budget_exceeded' });
  assert.equal(h.client.isOpen(), false);
  assert.equal(h.deepgram.isOpen(), false);
  assert.equal(h.ended[0].reason, 'control_closed');
  // Audio after the end goes nowhere.
  h.client.receive({ type: 'audio', data: pcm(3200) });
  await settle();
  assert.equal(h.deepgram.binary.length, 1);
});

test('an unreachable horse-power fails the auth instead of serving unbilled', async () => {
  const h = harness({ control: 'unreachable' });
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  await settle();
  assert.deepEqual(h.client.sent, [{ type: 'error', message: 'Transcription service error' }]);
  assert.equal(h.client.isOpen(), false);
  assert.deepEqual(h.calls.deepgram, []);
});

test('a provider that cannot be reached ends the session, and what was not sent is not billed', async () => {
  const h = harness({ deepgramFails: true });
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  await settle();
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'deepgram', model: 'nova-3' } });
  await settle();
  assert.deepEqual(h.client.sent.at(-1), { type: 'error', message: 'Transcription service error' });
  assert.deepEqual(h.control.sent.slice(1), [{ type: 'close' }]);
  assert.equal(h.ended[0].audio_bytes, 0);
});

test('a finalize the provider never answers is confirmed after the bound; with no provider, at once', async () => {
  const h = harness({ limits: { finalizeTimeoutMs: 30 } });
  await ready(h);
  h.client.receive({ type: 'finalize' });
  // The provider says nothing; only the bound can produce this.
  for (let i = 0; i < 200 && h.client.sent.at(-1).type !== 'finalized'; i++) await tick(10);
  assert.equal(h.client.sent.at(-1).type, 'finalized');
  assert.deepEqual(h.deepgram.sent.filter((m) => m.type !== 'KeepAlive'), [{ type: 'Finalize' }]);
  // The provider went away: the client is told, and a later finalize does not wait.
  h.deepgram.drop();
  await settle();
  assert.equal(h.client.sent.at(-1).type, 'closed');
  h.client.receive({ type: 'finalize' });
  await settle();
  assert.equal(h.client.sent.at(-1).type, 'finalized');
});

test('config is acknowledged and unknown message types are ignored', async () => {
  const h = harness();
  await ready(h);
  h.client.receive({ type: 'config', language: 'en' });
  h.client.receive({ type: 'ping' });
  await settle();
  assert.deepEqual(h.client.sent.at(-1), { type: 'config_ack' });
  assert.equal(h.client.isOpen(), true);
});

test('Tinfoil session: ready only after the pinned socket is up, and it carries the attestation the pin came from', async () => {
  const h = harness();
  h.client.receive({ type: 'auth', api_key: 'sk-test', provider: 'tinfoil', model: TINFOIL_STT_MODEL });
  await settle();
  assert.equal(h.control.sent[0].provider, 'tinfoil');
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'tinfoil', model: TINFOIL_STT_MODEL } });
  await settle();
  assert.equal(h.calls.tinfoil, 1);
  assert.deepEqual(h.calls.deepgram, []);
  // Connected, but the backend has not announced the session: not ready yet.
  assert.deepEqual(types(h.client), ['auth_result']);
  h.client.receive({ type: 'audio', data: pcm(3200) });
  await settle();
  assert.deepEqual(h.tinfoil.sent, []);

  h.tinfoil.receive({ type: 'session.created' });
  await settle();
  assert.deepEqual(h.tinfoil.sent, [{ type: 'session.update', model: TINFOIL_STT_MODEL }, { type: 'input_audio_buffer.commit' }]);
  assert.deepEqual(h.client.sent.at(-1), { type: 'ready', tinfoil: { bundle: BUNDLE, tls_public_key: PIN } });

  h.client.receive({ type: 'audio', data: pcm(3200) });
  await settle();
  assert.deepEqual(h.tinfoil.sent.at(-1), { type: 'input_audio_buffer.append', audio: pcm(3200) });
  h.tinfoil.receive({ type: 'transcription.delta', delta: 'hel' });
  h.tinfoil.receive({ type: 'transcription.delta', delta: 'lo' });
  assert.deepEqual(h.client.sent.at(-1), { type: 'transcript', text: 'hello', is_final: false, confidence: 1 });

  h.client.receive({ type: 'finalize' });
  await settle();
  assert.deepEqual(h.tinfoil.sent.at(-1), { type: 'input_audio_buffer.commit', final: true });
  h.tinfoil.receive({ type: 'transcription.done', text: 'Hello.' });
  assert.deepEqual(h.client.sent.slice(-2), [{ type: 'transcript', text: 'Hello.', is_final: true, confidence: 1 }, { type: 'finalized' }]);

  await tick(20);
  assert.deepEqual(h.control.sent.filter((m) => m.type === 'meter'), [{ type: 'meter', bytes: 3200 }]);
});

test('a private session that cannot reach the attested Tinfoil router fails; it is never served by Deepgram', async () => {
  const h = harness({ tinfoilFails: true });
  h.client.receive({ type: 'auth', api_key: 'sk-test', provider: 'tinfoil' });
  await settle();
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'tinfoil', model: TINFOIL_STT_MODEL } });
  await settle();
  assert.deepEqual(h.client.sent.at(-1), { type: 'error', message: 'Private transcription service unavailable' });
  assert.deepEqual(h.calls.deepgram, []);
  assert.equal(h.client.isOpen(), false);
});

test('a Tinfoil socket that never announces its session is given up on', async () => {
  const h = harness();
  h.client.receive({ type: 'auth', api_key: 'sk-test', provider: 'tinfoil' });
  await settle();
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'tinfoil', model: TINFOIL_STT_MODEL } });
  await tick(80);
  assert.deepEqual(h.client.sent.at(-1), { type: 'error', message: 'Private transcription service unavailable' });
  assert.equal(h.tinfoil.isOpen(), false);
  assert.equal(h.ended[0].reason, 'provider_timeout');
});

test('sealed session: the hello is answered under the attested key, and nothing after it travels in the clear', async () => {
  const recipient = await EhbpRecipient.generate();
  const h = harness({ recipient });
  const c = await sealedClient(recipient);

  h.client.receive({ type: 'hello', v: 1, enc: c.enc });
  await settle();
  assert.equal(h.client.sent.length, 1);
  // Only the holder of the enclave's private key can have produced this.
  const ack = c.open(h.client.sent[0]);
  assert.deepEqual({ type: ack.type, v: ack.v }, { type: 'hello_ack', v: 1 });
  assert.match(ack.n, /^[0-9a-f]{32}$/);

  h.client.receive(c.seal({ type: 'auth', api_key: 'sk-sealed', provider: 'tinfoil', n: ack.n }));
  await settle();
  assert.equal(h.control.sent[0].api_key, 'sk-sealed');
  assert.equal(h.control.sent[0].n, undefined);
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'tinfoil', model: TINFOIL_STT_MODEL } });
  await settle();
  h.tinfoil.receive({ type: 'session.created' });
  await settle();
  h.client.receive(c.seal({ type: 'audio', data: pcm(3200) }));
  await settle();
  h.tinfoil.receive({ type: 'transcription.done', text: 'secret words' });

  // Every message to the client is a sealed frame: no type, no transcript, no attestation in the clear.
  assert.ok(h.client.sent.every((m) => m.type === 'sealed' && Object.keys(m).length === 2));
  assert.ok(!JSON.stringify(h.client.sent).includes('secret words'));
  const opened = h.client.sent.slice(1).map((m) => c.open(m));
  assert.deepEqual(opened, [
    { type: 'auth_result', success: true },
    { type: 'ready', tinfoil: { bundle: BUNDLE, tls_public_key: PIN } },
    { type: 'transcript', text: 'secret words', is_final: true, confidence: 1 },
  ]);
  assert.deepEqual(h.tinfoil.sent.at(-1), { type: 'input_audio_buffer.append', audio: pcm(3200) });
  assert.equal(h.session.state().sealed, true);

  // A plain message after the hello ends the session: there is no downgrade.
  h.client.receive({ type: 'audio', data: pcm(3200) });
  await settle();
  assert.deepEqual(c.open(h.client.sent.at(-1)), { type: 'error', message: 'Sealed session violated' });
  assert.equal(h.client.isOpen(), false);
  assert.equal(h.ended[0].sealed, true);
});

test('sealed session: a recorded hello and auth, replayed on a new connection, are refused', async () => {
  const recipient = await EhbpRecipient.generate();
  const c = await sealedClient(recipient);
  const first = harness({ recipient });
  first.client.receive({ type: 'hello', v: 1, enc: c.enc });
  await settle();
  const auth = c.seal({ type: 'auth', api_key: 'sk-sealed', n: c.open(first.client.sent[0]).n });
  first.client.receive(auth);
  await settle();
  assert.equal(first.control.sent[0].api_key, 'sk-sealed');

  // The same bytes again: the same keys and counters, so the frame opens,
  // but it names the first connection's nonce.
  const replay = harness({ recipient });
  replay.client.receive({ type: 'hello', v: 1, enc: c.enc });
  await settle();
  replay.client.receive(auth);
  await settle();
  assert.equal(replay.client.isOpen(), false);
  assert.ok(!replay.control.sent.some((m) => m.type === 'auth'));
  // And an auth with no nonce at all.
  const bare = harness({ recipient });
  const c2 = await sealedClient(recipient);
  bare.client.receive({ type: 'hello', v: 1, enc: c2.enc });
  await settle();
  bare.client.receive(c2.seal({ type: 'auth', api_key: 'sk-sealed' }));
  await settle();
  assert.equal(bare.client.isOpen(), false);
  assert.ok(!bare.control.sent.some((m) => m.type === 'auth'));
});

test('a metered answer that names no provider is not taken as confirmation', async () => {
  const h = harness();
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  await settle();
  h.control.receive({ type: 'auth_result', success: true, metered: true });
  await settle();
  assert.equal(h.client.isOpen(), false);
  assert.ok(!h.client.sent.some((m) => m.type === 'ready'));
});

test('Deepgram is sent a KeepAlive while the session is open and none after', async () => {
  const h = harness({ limits: { deepgramKeepAliveMs: 15 } });
  await ready(h);
  await tick(50);
  const n = h.deepgram.sent.filter((m) => m.type === 'KeepAlive').length;
  assert.ok(n >= 1);
  h.client.receive({ type: 'close' });
  await settle();
  const after = h.deepgram.sent.filter((m) => m.type === 'KeepAlive').length;
  await tick(50);
  assert.equal(h.deepgram.sent.filter((m) => m.type === 'KeepAlive').length, after);
});

test('sealed session: a frame that does not authenticate ends the session', async () => {
  const recipient = await EhbpRecipient.generate();
  const h = harness({ recipient });
  const c = await sealedClient(recipient);
  h.client.receive({ type: 'hello', v: 1, enc: c.enc });
  await settle();
  const frame = c.seal({ type: 'auth', api_key: 'sk-test' });
  const raw = Buffer.from(frame.d, 'base64');
  raw[raw.length - 1] ^= 1;
  h.client.receive({ type: 'sealed', d: raw.toString('base64') });
  await settle();
  assert.equal(h.client.isOpen(), false);
  // Nothing from the frame reached horse-power; it is only told the session is over.
  assert.deepEqual(h.control.sent, [{ type: 'close' }]);
  assert.equal(h.ended[0].reason, 'seal_open_failed');
});

test('a hello that cannot be honoured is refused in the clear with a code, and never falls back to a plain session', async () => {
  const recipient = await EhbpRecipient.generate();
  const cases = [
    [{ recipient }, { type: 'hello', v: 1, enc: 'nothex' }],
    [{ recipient }, { type: 'hello', v: 2, enc: 'ab'.repeat(32) }],
    [{ recipient: null }, { type: 'hello', v: 1, enc: 'ab'.repeat(32) }],
  ];
  for (const [opts, hello] of cases) {
    const h = harness(opts);
    h.client.receive(hello);
    await settle();
    assert.deepEqual(h.client.sent, [{ type: 'error', message: 'Sealed session could not be established', code: 'seal_failed' }]);
    assert.equal(h.client.isOpen(), false);
    h.client.receive({ type: 'auth', api_key: 'sk-test' });
    await settle();
    assert.deepEqual(h.control.sent, []);
  }
});

test('a hello after auth has begun is a violation', async () => {
  const recipient = await EhbpRecipient.generate();
  const h = harness({ recipient });
  const c = await sealedClient(recipient);
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  await settle();
  h.client.receive({ type: 'hello', v: 1, enc: c.enc });
  await settle();
  assert.deepEqual(h.client.sent.at(-1), { type: 'error', message: 'Sealed session violated' });
  assert.equal(h.client.isOpen(), false);
});

test('a client that never authenticates, or goes silent, is dropped', async () => {
  const quiet = harness({ limits: { authTimeoutMs: 30 } });
  await tick(70);
  assert.equal(quiet.client.isOpen(), false);
  assert.equal(quiet.ended[0].reason, 'auth_timeout');

  const idle = harness({ limits: { idleTimeoutMs: 40 } });
  await ready(idle);
  await tick(90);
  assert.equal(idle.client.isOpen(), false);
  assert.equal(idle.ended[0].reason, 'idle');
  assert.deepEqual(idle.control.sent.at(-1), { type: 'close' });
});

test('a client that hangs up mid-connect leaves no provider socket behind', async () => {
  const h = harness();
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  await settle();
  h.control.receive({ type: 'auth_result', success: true, metered: true, upstream: { provider: 'deepgram', model: 'nova-3' } });
  h.client.drop();
  await settle();
  assert.equal(h.deepgram.isOpen(), false);
  assert.equal(h.control.isOpen(), false);
  assert.equal(h.ended.length, 1);
  assert.equal(h.ended[0].reason, 'client_gone');
});

test('an attestation refresh that began before an invalidate neither answers a later get nor refills the cache', async () => {
  const { createTinfoilAttestor } = await import('../src/tinfoil.mjs');
  const gates = [];
  let fetched = 0;
  const attestor = createTinfoilAttestor({
    enclaveHost: 'router.test',
    port: 1,
    fetchBundle: () => new Promise((resolve) => gates.push(() => resolve({ id: ++fetched }))),
    verify: async (bundle) => ({ hpkePublicKeyHex: 'aa', measurement: 'm'.repeat(32), tlsPublicKeyFingerprint: `pin-${bundle.id}`, bundle }),
  });
  const stale = attestor.get();
  attestor.invalidate();
  const fresh = attestor.get();
  gates[0]();
  assert.equal((await stale).tlsPublicKeyFingerprint, 'pin-1');
  gates[1]();
  assert.equal((await fresh).tlsPublicKeyFingerprint, 'pin-2');
  // The cache holds the one fetched after the invalidate.
  assert.equal((await attestor.get()).tlsPublicKeyFingerprint, 'pin-2');
  assert.equal(gates.length, 2);
});

test('audio accepted before the client hangs up is still forwarded and metered', async () => {
  const h = harness();
  await ready(h);
  h.client.receive({ type: 'audio', data: pcm(1600) });
  h.client.drop();
  await settle();
  assert.equal(h.ended[0].audio_bytes, 1600);
  assert.equal(h.control.sent.filter((m) => m.type === 'meter').reduce((n, m) => n + m.bytes, 0), 1600);
});

test('a client that outruns a stalled horse-power handshake is ended, not buffered', async () => {
  const h = harness({ control: 'stalled', limits: { maxQueuedBytes: 4096 } });
  h.client.receive({ type: 'auth', api_key: 'sk-test' });
  for (let i = 0; i < 4; i++) h.client.receive({ type: 'audio', data: pcm(1200) });
  await settle();
  assert.equal(h.client.isOpen(), false);
  assert.equal(h.ended[0].reason, 'queue_overflow');
  // Empty messages cost something too.
  const e = harness({ control: 'stalled', limits: { maxQueuedBytes: 4096 } });
  e.client.receive({ type: 'auth', api_key: 'sk-test' });
  for (let i = 0; i < 8; i++) e.client.receive({});
  await settle();
  assert.equal(e.ended[0].reason, 'queue_overflow');
});
