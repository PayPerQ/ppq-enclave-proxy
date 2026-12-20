// The PII detector is only ever reached through its verified attestation
// (pii/attestedDetector.mjs). These tests run the REAL attestor schedule
// (createTinfoilAttestor + verifyTinfoilDocument) with only the SEV-SNP/Sigstore
// verifier replaced, and a detector that is a real EHBP recipient, so "the
// detector received the text" means it could actually open it. Fixtures are
// fictional.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EhbpRecipient } from '../src/ehbp-server.mjs';
import { createTinfoilAttestor, fetchTinfoilBundle, ATTESTATION_TTL_MS, ENCAP_KEY_HEADER } from '../src/tinfoil.mjs';
import { fetchTinfoilDocument, verifyTinfoilDocument, ATTESTATION_DOCUMENT_PATH, MAX_DOCUMENT_BYTES } from '../src/tinfoilDocument.mjs';
import { createAttestedDetector, DETECTOR_PLACEMENTS } from '../src/pii/attestedDetector.mjs';
import { piiFailureReason } from '../src/errorReport.mjs';

const HOST = 'detector.example.test';
const URL_ = `https://${HOST}/redact`;
const REPO = DETECTOR_PLACEMENTS['tinfoil-hosted'].configRepo;
const GOOD = 'a1'.repeat(48);
const BAD = 'b2'.repeat(48);
const TEXT = 'Hi, I am Jane Roe.';

const X25519 = 'https://tinfoil.sh/key/x25519-hpke/v1';
const NONCE = new Uint8Array(32).fill(7);
const NONCE_HEX = Buffer.from(NONCE).toString('hex');

/**
 * A stand-in for @tinfoilsh/verifier 2.x with the rules these tests exercise:
 * the document answers the caller's nonce, its provenance is for the pinned
 * repo, and the release's code measurement (`digest`) equals the measurement
 * in the enclave's report, else it throws.
 */
const fakeVerifier = async () => ({
  async verifyV3(document, nonce, pin) {
    const doc = JSON.parse(Buffer.from(document).toString('utf8'));
    if (doc.nonce !== Buffer.from(nonce).toString('hex')) throw new Error('document answers another nonce');
    if (doc.repo !== pin.repo) throw new Error('provenance is for another repo');
    if (doc.measurement !== doc.digest) throw new Error('measurement mismatch');
    return {
      verifiedFacts: {
        hpkePublicKey: doc.hpkePublicKey,
        hpkePublicKeyFormat: doc.format ?? X25519,
        ...(doc.freshUntil ? { freshnessExpiresAt: new Date(doc.freshUntil) } : {}),
      },
      toJSON: () => ({ verified_facts: { enclave_measurement: { platform: 'sev-snp', launch: doc.measurement } } }),
    };
  },
});

/** What fetchTinfoilDocument resolves to, for a fake document. */
function bundle({ nonce = NONCE_HEX, digest = GOOD, measurement = GOOD, repo = REPO, hpkePublicKey, format, freshUntil }) {
  return {
    document: new Uint8Array(Buffer.from(JSON.stringify({ nonce, repo, digest, measurement, hpkePublicKey, format, freshUntil }))),
    nonce: NONCE,
  };
}

/**
 * A fake hosted detector that is a real EHBP recipient. `fetch` is what the
 * adapter calls; `seen` records whether each request could be OPENED.
 */
async function sealedDetector() {
  const recipient = await EhbpRecipient.generate();
  const publicKeyHex = await recipient.publicKeyHex();
  const seen = [];
  const state = { mode: 'ok' };
  const fetch = async (url, init) => {
    const raw = Buffer.from(init.body);
    const encap = init.headers[ENCAP_KEY_HEADER];
    let opened = null;
    try {
      opened = encap ? await recipient.openRequest(encap, raw) : null;
    } catch {
      opened = null;
    }
    const text = opened ? JSON.parse(opened.plaintext.toString('utf8')).text : null;
    seen.push({ url, raw, auth: init.headers.authorization, opened: Boolean(opened), text });
    if (!opened) return { ok: false, status: 400 };
    if (state.mode === 'rotated') return { ok: false, status: 422 };
    const start = [...text].indexOf('J');
    const answer = JSON.stringify({ detected_spans: text.includes('Jane Roe') ? [{ label: 'private_person', start, end: start + 8 }] : [] });
    if (state.mode === 'plaintext') {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(answer) };
    }
    const encryptor = await recipient.responseEncryptor(opened.exportedSecret, opened.requestEnc);
    const frame = await encryptor.encrypt(Buffer.from(answer));
    return {
      ok: true,
      status: 200,
      headers: { get: (n) => (n.toLowerCase() === 'ehbp-response-nonce' ? encryptor.responseNonceHex : null) },
      arrayBuffer: async () => frame,
    };
  };
  return { publicKeyHex, fetch, seen, state };
}

/** The production attestor, with only the network fetch and the SEV/Sigstore verifier faked. */
function attestorFor(atc, { now = Date.now } = {}) {
  return createTinfoilAttestor({
    enclaveHost: HOST,
    port: 1,
    configRepo: REPO,
    now,
    fetchBundle: async (args) => {
      atc.calls.push(args);
      return atc.answer();
    },
    verify: (b, opts) => verifyTinfoilDocument(b, { ...opts, verifierImpl: fakeVerifier }),
  });
}

const make = (det, attestor, extra = {}) =>
  createAttestedDetector({ kind: 'tinfoil-hosted', url: URL_, apiKey: 'test-key', fetch: det.fetch, attestor, ...extra });

test('valid attestation: text is sealed to the attested key, the detector opens it, spans come back', async () => {
  const det = await sealedDetector();
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex }) };
  const d = make(det, attestorFor(atc));
  const { spans, calls } = await d.detect([TEXT, '']);
  assert.equal(calls, 1);
  assert.deepEqual(spans, [[{ start: 9, end: 17, cls: 'PERSON' }], []]);
  assert.equal(det.seen.length, 1);
  assert.equal(det.seen[0].opened, true);
  assert.equal(det.seen[0].text, TEXT);
  assert.equal(det.seen[0].auth, 'Bearer test-key');
  assert.equal(det.seen[0].raw.includes(Buffer.from('Jane Roe')), false, 'the wire body is ciphertext');
  // The document was asked for from THIS host, under THIS placement's config repo.
  assert.deepEqual(atc.calls, [{ atcPort: undefined, port: 1, enclaveHost: HOST, configRepo: REPO }]);
});

for (const [name, answer] of [
  ['wrong measurement', (k) => bundle({ hpkePublicKey: k, measurement: BAD })],
  ['provenance for another repo', (k) => bundle({ hpkePublicKey: k, repo: 'someone/else' })],
  ['document answers another nonce', (k) => bundle({ hpkePublicKey: k, nonce: 'ee'.repeat(32) })],
  ['attestation fetch fails', () => { throw new Error('attestation document HTTP 503'); }],
  ['verified attestation carries no key', () => bundle({ hpkePublicKey: '' })],
  ['verified key is not X25519', (k) => bundle({ hpkePublicKey: k, format: 'https://tinfoil.sh/key/mlkem768-x25519-hpke/v1' })],
]) {
  test(`fail closed — ${name}: rejects "attestation" and the detector is never called`, async () => {
    const det = await sealedDetector();
    const atc = { calls: [], answer: () => answer(det.publicKeyHex) };
    const d = make(det, attestorFor(atc));
    await assert.rejects(d.detect([TEXT]), (e) => e.code === 'pii_detector_failed' && e.reason === 'attestation');
    assert.equal(det.seen.length, 0, 'no bytes reached the detector');
    assert.equal(piiFailureReason({ reason: 'attestation' }), 'ATTESTATION');
  });
}

test('a failed attestation is not cached: the next request re-verifies', async () => {
  const det = await sealedDetector();
  let measurement = BAD;
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex, measurement }) };
  const d = make(det, attestorFor(atc));
  await assert.rejects(d.detect([TEXT]), { reason: 'attestation' });
  measurement = GOOD;
  assert.equal((await d.detect([TEXT])).calls, 1);
  assert.equal(atc.calls.length, 2);
});

test('the cache cannot mask a changed measurement beyond its TTL', async () => {
  const det = await sealedDetector();
  let t = 1_000_000;
  let measurement = GOOD;
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex, measurement }) };
  const d = make(det, attestorFor(atc, { now: () => t }));
  assert.equal((await d.detect([TEXT])).calls, 1);
  // The detector is redeployed with code whose measurement no longer matches.
  measurement = BAD;
  t += ATTESTATION_TTL_MS - 1;
  assert.equal((await d.detect([TEXT])).calls, 1, 'inside the TTL the verified key is reused');
  assert.equal(atc.calls.length, 1);
  t += 1;
  const before = det.seen.length;
  await assert.rejects(d.detect([TEXT]), { reason: 'attestation' });
  assert.equal(atc.calls.length, 2, 'the TTL forced a re-verification');
  assert.equal(det.seen.length, before, 'nothing was sent after the re-verification failed');
});

test('a verification is not reused past the freshness deadline the verifier reports, even inside the TTL', async () => {
  const det = await sealedDetector();
  let t = 1_000_000;
  // Each document is fresh for one minute from when it is served.
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex, freshUntil: t + 60_000 }) };
  const d = make(det, attestorFor(atc, { now: () => t }));
  await d.detect([TEXT]);
  t += 59_999;
  await d.detect([TEXT]);
  assert.equal(atc.calls.length, 1);
  t += 1;
  await d.detect([TEXT]);
  assert.equal(atc.calls.length, 2, 'the freshness deadline forced a re-verification');
});

test('a verification whose freshness deadline has already passed is refused, not used once', async () => {
  const det = await sealedDetector();
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex, freshUntil: 999_999 }) };
  const d = make(det, attestorFor(atc, { now: () => 1_000_000 }));
  await assert.rejects(d.detect([TEXT]), { reason: 'attestation' });
  assert.equal(det.seen.length, 0, 'no bytes reached the detector');
});

test('a 422 (detector rotated its key) fails the request and forces re-attestation', async () => {
  const det = await sealedDetector();
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex }) };
  const d = make(det, attestorFor(atc));
  await d.detect([TEXT]);
  det.state.mode = 'rotated';
  await assert.rejects(d.detect([TEXT]), { reason: 'http_status', status: 422 });
  det.state.mode = 'ok';
  await d.detect([TEXT]);
  assert.equal(atc.calls.length, 2);
});

test('an endpoint that is not the attested enclave cannot read the text', async () => {
  // Attestation is valid, but it vouches for a DIFFERENT key than the one the
  // endpoint on the other end of the tunnel holds (a substituted detector).
  const det = await sealedDetector();
  const attested = await EhbpRecipient.generate();
  const atc = { calls: [], answer: async () => bundle({ hpkePublicKey: await attested.publicKeyHex() }) };
  const d = make(det, attestorFor(atc));
  await assert.rejects(d.detect([TEXT]), { reason: 'http_status' });
  assert.equal(det.seen.length, 1);
  assert.equal(det.seen[0].opened, false, 'the substitute could not open the body');
  assert.equal(det.seen[0].raw.includes(Buffer.from('Jane Roe')), false);
});

test('a reply that is not sealed to this request is refused as bad_response', async () => {
  const det = await sealedDetector();
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex }) };
  const d = make(det, attestorFor(atc));
  det.state.mode = 'plaintext';
  await assert.rejects(d.detect([TEXT]), { reason: 'bad_response' });
});

test('no attestor is a configuration error, not an unattested detector', async () => {
  const det = await sealedDetector();
  assert.throws(() => make(det, undefined), { reason: 'bad_config' });
  assert.throws(() => make(det, { get: async () => ({}) }), { reason: 'bad_config' });
});

test('all-empty input neither attests nor sends', async () => {
  const det = await sealedDetector();
  const atc = { calls: [], answer: () => bundle({ hpkePublicKey: det.publicKeyHex }) };
  const d = make(det, attestorFor(atc));
  assert.deepEqual(await d.detect(['', '  ']), { spans: [[], []], calls: 0, inputTokens: 0, inputTokensEstimated: false });
  assert.equal(atc.calls.length, 0);
  assert.equal(det.seen.length, 0);
});

test('a caller abort while attestation is pending rejects "aborted" and sends nothing', async () => {
  const det = await sealedDetector();
  let release;
  const atc = { calls: [], answer: () => new Promise((r) => { release = () => r(bundle({ hpkePublicKey: det.publicKeyHex })); }) };
  const d = make(det, attestorFor(atc));
  const ctrl = new AbortController();
  const p = d.detect([TEXT], { signal: ctrl.signal });
  await new Promise((r) => setImmediate(r));
  ctrl.abort();
  await assert.rejects(p, { reason: 'aborted' });
  release();
  assert.equal(det.seen.length, 0);
});

test('fetchTinfoilBundle names the config repo for a non-router enclave, as the Tinfoil SDK does', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fetchTinfoilBundle({ atcPort: server.address().port, enclaveHost: HOST, configRepo: REPO, requestImpl: http.request });
    assert.deepEqual(seen[0], { enclaveUrl: `https://${HOST}`, repo: REPO });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

/** A local stand-in for the detector's attestation endpoint; `answer(req, res)` replies. */
async function documentServer(answer) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, host: req.headers.host });
    answer(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  };
  return { seen, port: server.address().port, stop };
}

test('fetchTinfoilDocument GETs the host\'s own document for a fresh 32-byte nonce', async () => {
  const s = await documentServer((req, res) => res.end(Buffer.from([1, 2, 3])));
  try {
    const args = { port: s.port, enclaveHost: HOST, requestImpl: http.request };
    const a = await fetchTinfoilDocument(args);
    const b = await fetchTinfoilDocument(args);
    assert.deepEqual([...a.document], [1, 2, 3]);
    assert.equal(a.nonce.length, 32);
    assert.notDeepEqual(a.nonce, b.nonce);
    assert.deepEqual(s.seen[0], {
      method: 'GET',
      url: `${ATTESTATION_DOCUMENT_PATH}?nonce=${Buffer.from(a.nonce).toString('hex')}`,
      host: HOST,
    });
  } finally {
    await s.stop();
  }
});

test('fetchTinfoilDocument rejects a non-200, an oversized body, and a missing tunnel', async () => {
  const bad = await documentServer((req, res) => { res.writeHead(503); res.end('{}'); });
  const big = await documentServer((req, res) => res.end(Buffer.alloc(MAX_DOCUMENT_BYTES + 1)));
  try {
    await assert.rejects(fetchTinfoilDocument({ port: bad.port, enclaveHost: HOST, requestImpl: http.request }), /HTTP 503/);
    await assert.rejects(fetchTinfoilDocument({ port: big.port, enclaveHost: HOST, requestImpl: http.request }), /too large/);
    await assert.rejects(fetchTinfoilDocument({ port: 0, enclaveHost: HOST }), /no tunnel/);
  } finally {
    await bad.stop();
    await big.stop();
  }
});

test('verifyTinfoilDocument returns the verified key and measurement, and refuses what it cannot pin', async () => {
  const key = 'ab'.repeat(32);
  const v = await verifyTinfoilDocument(bundle({ hpkePublicKey: key }), { enclaveHost: HOST, configRepo: REPO, verifierImpl: fakeVerifier });
  assert.deepEqual(v, { hpkePublicKeyHex: key, tlsPublicKeyFingerprint: '', measurement: GOOD, domain: HOST });
  await assert.rejects(verifyTinfoilDocument(bundle({ hpkePublicKey: key }), { verifierImpl: fakeVerifier }), /no config repo/);
  await assert.rejects(verifyTinfoilDocument({ domain: HOST }, { configRepo: REPO, verifierImpl: fakeVerifier }), /nothing to verify/);
});

test('live: the hosted detector\'s document verifies against its config repo', { skip: process.env.TINFOIL_LIVE !== '1' }, async () => {
  const host = DETECTOR_PLACEMENTS['tinfoil-hosted'].host;
  const { default: https } = await import('node:https');
  const fetched = await fetchTinfoilDocument({ port: 443, enclaveHost: host, requestImpl: (o, cb) => https.request({ ...o, host }, cb) });
  const v = await verifyTinfoilDocument(fetched, { enclaveHost: host, configRepo: REPO });
  assert.match(v.hpkePublicKeyHex, /^[0-9a-f]{64}$/);
  assert.match(v.measurement, /^[0-9a-f]{96}$/);
});
