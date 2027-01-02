import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Identity, extractSessionRecoveryToken, deriveResponseKeys, encryptChunk, bytesToHex } from 'ehbp';
import { openEnclaveResponse } from './nitro-secure-fetch.mjs';

const ANSWER = '{"choices":[{"message":{"content":"hello"}}]}';

async function exchange() {
  const identity = await Identity.generate();
  const { context } = await identity.encryptRequestWithContext(
    new Request('https://enclave.example/v1/chat/completions', { method: 'POST', body: '{}' }),
  );
  const seal = async (text, status) => {
    const { exportedSecret, requestEnc } = await extractSessionRecoveryToken(context);
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    const km = await deriveResponseKeys(exportedSecret, requestEnc, nonce);
    const ct = await encryptChunk(km, 0, new TextEncoder().encode(text));
    const frame = new Uint8Array(4 + ct.length);
    new DataView(frame.buffer).setUint32(0, ct.length);
    frame.set(ct, 4);
    return new Response(frame, { status, headers: { 'Ehbp-Response-Nonce': bytesToHex(nonce) } });
  };
  return { open: (sent) => openEnclaveResponse(identity, sent, context), seal };
}

for (const status of [200, 201, 202, 203, 206, 299, 300, 302, 399]) {
  test(`an unsealed ${status} is rejected`, async () => {
    const { open } = await exchange();
    await assert.rejects(open(new Response(ANSWER, { status })), /Ehbp-Response-Nonce/);
  });
}

test('an unsealed success with an invented nonce is rejected', async () => {
  const { open } = await exchange();
  const headers = { 'Ehbp-Response-Nonce': 'ab'.repeat(32) };
  await assert.rejects(async () => (await open(new Response(`\0\0\0\x20${ANSWER}`, { status: 201, headers }))).text());
});

for (const status of [200, 201, 400, 502]) {
  test(`a sealed ${status} is opened`, async () => {
    const { open, seal } = await exchange();
    const res = await open(await seal(ANSWER, status));
    assert.equal(res.status, status);
    assert.equal(await res.text(), ANSWER);
  });
}

for (const status of [400, 401, 402, 429, 503]) {
  test(`an unsealed ${status} keeps its status and message`, async () => {
    const { open } = await exchange();
    const res = await open(new Response('{"error":"no credit"}', { status }));
    assert.equal(res.status, status);
    assert.equal(await res.text(), '{"error":"no credit"}');
  });
}
