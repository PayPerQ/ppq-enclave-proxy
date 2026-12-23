/**
 * Tinfoil attestation documents (attestation-collaterals/v3).
 *
 * The enclave serves its own document for a nonce the caller picks:
 * `GET /.well-known/tinfoil-attestation?nonce=<hex>`, fetched through that
 * host's own tunnel (no ATC round trip). `@tinfoilsh/verifier` 2.x (installed
 * as `tinfoil-verifier-v2`) checks the nonce binding, the hardware quote, the
 * Sigstore provenance of the pinned config repo and that the measurements
 * agree. It opens no connection.
 *
 * `fetchTinfoilDocument` and `verifyTinfoilDocument` are createTinfoilAttestor's
 * `fetchBundle` and `verify`, so the TTL, single-flight and invalidation
 * schedule is the one in tinfoil.mjs.
 */
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { Verifier, KEY_X25519_HPKE_V1_FORMAT, NONCE_SIZE } from 'tinfoil-verifier-v2';

export const ATTESTATION_DOCUMENT_PATH = '/.well-known/tinfoil-attestation';
/** A document is ~90 KB; anything far past that is not one. */
export const MAX_DOCUMENT_BYTES = 1024 * 1024;
/**
 * The Tinfoil SDK identity headers of a relayed request, for the document
 * fetch made on its behalf: only these two names, only short token values.
 */
export function sdkIdentityHeaders(requestHeaders) {
  const out = {};
  for (const name of ['tinfoil-sdk', 'tinfoil-sdk-version']) {
    const value = requestHeaders?.[name];
    if (typeof value === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(value)) out[name] = value;
  }
  return out;
}

/** A nonce as a relay client sends it: NONCE_SIZE bytes, lowercase hex. */
export const NONCE_HEX_RE = new RegExp(`^[0-9a-f]{${NONCE_SIZE * 2}}$`);

/**
 * Fetch the document `enclaveHost` serves for a nonce: a fresh one, or the
 * caller's (the relay, whose client picked it). Resolves to
 * `{ document, nonce }`; the nonce is what the verifier binds the document to.
 */
export function fetchTinfoilDocument({
  port,
  enclaveHost,
  nonce = randomBytes(NONCE_SIZE),
  // Extra request headers (the relay forwards its client's SDK identity).
  headers = {},
  // Aborting it ends the fetch (the relay's client went away).
  signal,
  requestImpl = https.request,
  timeoutMs = 15_000,
}) {
  return new Promise((resolve, reject) => {
    if (!port || !enclaveHost) return reject(new Error('attestation document: no tunnel'));
    const path = `${ATTESTATION_DOCUMENT_PATH}?nonce=${Buffer.from(nonce).toString('hex')}`;
    // `timeout` is socket inactivity only; this is the wall-clock bound.
    const deadline = setTimeout(() => req.destroy(new Error(`${enclaveHost}: attestation document deadline exceeded`)), timeoutMs);
    deadline.unref?.();
    const done = (fn) => (v) => {
      clearTimeout(deadline);
      fn(v);
    };
    resolve = done(resolve);
    reject = done(reject);
    const req = requestImpl(
      {
        host: '127.0.0.1',
        port,
        servername: enclaveHost,
        method: 'GET',
        path,
        headers: { ...headers, host: enclaveHost, accept: 'application/json' },
        timeout: timeoutMs,
        ...(signal ? { signal } : {}),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(new Error(`${enclaveHost}: attestation document HTTP ${res.statusCode}`));
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes > MAX_DOCUMENT_BYTES) return req.destroy(new Error(`${enclaveHost}: attestation document too large`));
          chunks.push(c);
        });
        res.on('end', () => resolve({ document: new Uint8Array(Buffer.concat(chunks)), nonce: new Uint8Array(nonce) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${enclaveHost}: attestation document timeout`)));
    req.on('error', reject);
    req.end();
  });
}

// One verifier for the process: it carries the embedded trust roots and keeps
// no state between calls. A failed build is not cached.
let verifierPromise = null;
function defaultVerifier() {
  if (!verifierPromise) {
    verifierPromise = Verifier.create().catch((e) => {
      verifierPromise = null;
      throw e;
    });
  }
  return verifierPromise;
}

/**
 * Verify a fetched document against `configRepo` and return the X25519 HPKE
 * key it endorses, in the shape createTinfoilAttestor caches. `verifierImpl`
 * is injectable so the schedule around it can be tested without a real quote.
 */
export async function verifyTinfoilDocument(fetched, { enclaveHost, configRepo, verifierImpl } = {}) {
  const { document, nonce } = fetched || {};
  if (!(document instanceof Uint8Array) || !(nonce instanceof Uint8Array)) {
    throw new Error('attestation document: nothing to verify');
  }
  if (!configRepo) throw new Error('attestation document: no config repo to pin');
  const verifier = verifierImpl ? await verifierImpl() : await defaultVerifier();
  const report = await verifier.verifyV3(document, nonce, { repo: configRepo });
  const facts = report?.verifiedFacts;
  const hpkePublicKeyHex = String(facts?.hpkePublicKey || '').toLowerCase();
  // sealForTinfoil seals with DHKEM(X25519); a key in any other format is not one it can use.
  if (facts?.hpkePublicKeyFormat !== KEY_X25519_HPKE_V1_FORMAT || !/^[0-9a-f]{64}$/.test(hpkePublicKeyHex)) {
    throw new Error('verified attestation carries no X25519 HPKE key');
  }
  const tlsFp = String(facts.tlsPublicKeyFP || '').toLowerCase();
  const measured = report.toJSON?.().verified_facts?.enclave_measurement;
  // When the endorsements behind this verification stop being fresh; the
  // attestor re-verifies no later than this, whatever its TTL.
  const expires = facts.freshnessExpiresAt instanceof Date ? facts.freshnessExpiresAt.getTime() : NaN;
  return {
    hpkePublicKeyHex,
    tlsPublicKeyFingerprint: /^[0-9a-f]{64}$/.test(tlsFp) ? tlsFp : '',
    measurement: String(measured?.launch || measured?.mrtd || ''),
    domain: enclaveHost || '',
    ...(Number.isFinite(expires) ? { expiresAt: expires } : {}),
  };
}
