/**
 * nitro-secure-fetch — the browser transport core for the PPQ enclave.
 *
 * Combines the two reusable pieces into a single encrypting `fetch`:
 *   1. verify the enclave's AWS Nitro attestation (browser-verify.mjs) and
 *      extract its HPKE public key,
 *   2. HPKE-seal request bodies / open responses with the `ehbp` client bound to
 *      that VERIFIED key.
 *
 * If verification fails, no fetch function is returned — the caller cannot send.
 * This is exactly what the frontend's `getChatTransport('nitro')` will wrap.
 *
 * Isomorphic: runs in the browser and in Node 22 (WebCrypto + fetch globals).
 */

import { verifyAttestation, bytesToHex } from './browser-verify.mjs';
import { Identity } from 'ehbp';

// Set by the enclave on every response it seals.
const RESPONSE_NONCE_HEADER = 'Ehbp-Response-Nonce';

/**
 * Open a response to a sealed request. Only an error (4xx/5xx) may come back
 * unsealed: auth and balance refusals are issued before the request is opened.
 * Anything else must be sealed, and throws when it is not.
 */
export async function openEnclaveResponse(identity, sent, context) {
  if (sent.status >= 400 && !sent.headers.get(RESPONSE_NONCE_HEADER)) return sent;
  return identity.decryptResponseWithContext(sent, context);
}

/**
 * @param {{baseURL: string, expectedPcr0: string}} opts
 * @returns {Promise<{fetch: typeof fetch, hpkePublicKeyHex: string, pcrs: object}>}
 */
export async function createNitroSecureFetch({ baseURL, expectedPcr0 }) {
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const attRes = await fetch(`${baseURL}/attestation?nonce=${nonce}`);
  if (!attRes.ok) throw new Error(`attestation fetch failed: HTTP ${attRes.status}`);
  const att = await attRes.json();

  // Trust gate — throws if the enclave isn't the published, attested image.
  const { hpkePublicKeyHex, pcrs } = await verifyAttestation(att.attestation_document_b64, {
    expectedPcr0,
    nonceHex: nonce,
  });

  const identity = await Identity.fromPublicKeyHex(hpkePublicKeyHex);

  const secureFetch = async (input, init = {}) => {
    const req = new Request(input, init);
    const { request: encReq, context } = await identity.encryptRequestWithContext(req);

    const body = encReq.body ? await encReq.arrayBuffer() : undefined;
    const sent = await fetch(encReq.url, {
      method: encReq.method,
      headers: encReq.headers,
      body,
    });
    // A request without a body is not sealed, so neither is its response.
    if (!context) return sent;
    return openEnclaveResponse(identity, sent, context);
  };

  return { fetch: secureFetch, hpkePublicKeyHex, pcrs };
}
