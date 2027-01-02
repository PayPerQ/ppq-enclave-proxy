// Every failure report in the server says whether it is the request's final
// failure (`terminal`) and which request it belongs to (`settle_id`). Some of
// those branches cannot be driven from outside (an attestation-bound upstream
// that answers without its nonce, a binding violation, a sealed opener that
// fails), so this pins the whole call-site table at the source: a new site, or
// a site whose `terminal` changes, must update this table on purpose.
// The observable behaviour of the drivable sites is in report-context.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');

/** Each `reportEnclaveError(...)` call: its code token and argument text. */
function callSites() {
  const sites = [];
  const re = /reportEnclaveError\(/g;
  let m;
  while ((m = re.exec(SRC))) {
    if (/function\s+$/.test(SRC.slice(m.index - 20, m.index))) continue; // the definition
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < SRC.length && depth; i++) {
      if (SRC[i] === '(') depth++;
      else if (SRC[i] === ')') depth--;
    }
    const args = SRC.slice(m.index + m[0].length, i - 1);
    const code = args.split(',')[0].trim().replace(/^ERROR_CODES\./, '');
    const terminal = /\bterminal:\s*([^,\n]+?),?\s*$/m.exec(args)?.[1] ?? null;
    sites.push({ code, terminal, args });
  }
  return sites;
}

// Source order. `code` is the ERROR_CODES key, or the local variable when the
// code is chosen at runtime. `terminal` is the literal expression in the call.
const EXPECTED = [
  ['code', null],                          // passthrough events: not a query, nothing to settle
  ['SETTLE_FAILED_PERMANENT', 'false'],    // settle bookkeeping, not a query outcome
  ['REQUEST_UNREADABLE', 'true'],          // chat
  ['code', 'true'],                        // chat model rejection before authorize
  ['code', 'true'],                        // chat authorize refused
  ['CLIENT_ABORT', 'true'],                // client left before an upstream was chosen (after authorize, before a
                                           // candidate is sent, or during the 429/503 retry pause): no send, no settle
  ['code', 'true'],                        // chat smart routing rejected
  ['FREE_MODEL_UNAUTHORIZED', 'true'],
  ['MODEL_REJECTED', 'true'],              // pii: the resolved model is private or Tinfoil-routed (hp #1046)
  ['PII_DETECTOR_FAILED', 'true'],         // fails closed before the model: 503, no settle
  ['TRANSFORM_FAILED', 'true'],
  ['MODERATION_BLOCKED', 'true'],          // lab moderation in enforce: refused before any upstream, no settle (hp ADR 0005)
  ['MODEL_REJECTED_PRIVATE_PATH', 'true'],
  ['UPSTREAM_UNREACHABLE', 'true'],        // public model routed to the private provider
  ['TINFOIL_ATTESTATION_FAILED', 'false'], // candidate skipped; a final unreachable follows
  ['UPSTREAM_ERROR_STATUS', 'true'],       // a lab's policy refusal (cyber_policy) is the answer: not replayed on OpenRouter, no settle
  ['MODEL_REJECTED', 'true'],              // direct-only model refused 400: the caller's request, no settle; releases the hold (#496)
  ['UPSTREAM_UNREACHABLE', 'true'],        // direct-only model: its one upstream was skipped or failed, no fallback
  ['UPSTREAM_UNREACHABLE', 'false'],       // provider/host/key_ref disagree: the next candidate is tried
  ['UPSTREAM_UNREACHABLE', 'false'],       // binding violation: the next candidate is tried
  ['UPSTREAM_UNREACHABLE', 'true'],        // last candidate failed
  ['UPSTREAM_UNREACHABLE', 'true'],        // no candidate chosen
  ['UPSTREAM_ERROR_STATUS', 'false'],      // passed through and settled
  ['STREAM_FAILED', 'true'],               // attested answer without its nonce: 502, no settle
  ['STREAM_FAILED', 'true'],               // sealed answer could not be opened: 502, no settle
  ['UPSTREAM_ERROR_STATUS', 'false'],      // the same answer, once its body named billing on OUR account (PROVIDER_ACCOUNT); still settles
  ['STREAM_FAILED', 'false'],              // chat pii: answer could not be restored (over the bound), settles
  ['TINFOIL_USAGE_MISSING', 'false'],      // raised inside the settle
  ['CLIENT_ABORT', 'false'],               // settles what was delivered
  ['STREAM_FAILED', 'false'],              // chat: a non-streaming translated answer came out as the error envelope under a 200, settles (hp #1159)
  ['STREAM_FAILED', 'false'],              // broke mid-stream, settles
  ['REQUEST_UNREADABLE', 'true'],          // decisions
  ['code', 'true'],                        // decisions authorize refused
  ['CLIENT_ABORT', 'true'],                // decisions: client left during authorize — hp releases its hold (hp #1046)
  ['UPSTREAM_UNREACHABLE', 'true'],
  ['STREAM_FAILED', 'true'],               // body unreadable, no settle
  ['UPSTREAM_ERROR_STATUS', 'true'],       // a refused request never settles
  ['DECISIONS_USAGE_MISSING', 'false'],    // settles at zero
  // Text-to-speech (#397, speech.mjs): nothing settles until the first audio
  // byte; after it, what was delivered settles.
  ['REQUEST_UNREADABLE', 'true'],          // speech
  ['code', 'true'],                        // speech: authorize refused
  ['CLIENT_ABORT', 'true'],                // speech: client left during authorize (hp #1046)
  ['UPSTREAM_UNREACHABLE', 'true'],        // speech: no usable candidate, binding refused, or no tunnel/key — no fallback
  ['REQUEST_UNREADABLE', 'true'],          // speech: nothing to say once chunked (post-authorize, releases the hold)
  ['TINFOIL_ATTESTATION_FAILED', 'true'],  // speech: Voxtral's router could not be attested; final (no fallback for a private request)
  ['STREAM_FAILED', 'false'],              // speech: a later chunk could not be built, audio ends here, settles
  ['TINFOIL_ATTESTATION_FAILED', 'true'],  // speech: the router's key rotated and could not be re-attested before any audio; final
  ['STREAM_FAILED', 'false'],              // speech: the same mid-way, audio ends here, settles
  ['UPSTREAM_UNREACHABLE', 'true'],        // speech: first chunk unreachable, 502, no settle
  ['STREAM_FAILED', 'false'],              // speech: a later chunk unreachable, settles
  ['UPSTREAM_ERROR_STATUS', 'true'],       // speech: the provider refused the first chunk; passed through, never settles
  ['UPSTREAM_ERROR_STATUS', 'false'],      // speech: a later chunk refused, settles
  ['STREAM_FAILED', 'true'],               // speech: first chunk unreadable or unsealable, 502, no settle
  ['STREAM_FAILED', 'false'],              // speech: a later chunk broke, settles
  ['STREAM_FAILED', 'true'],               // speech: every chunk 2xx and no audio byte, 502, no settle
  ['CLIENT_ABORT', 'true'],                // speech: client left before any chunk was sent upstream
  // The dialect relay (#275, #280): /v1/messages and /v1/responses share it.
  ['REQUEST_UNREADABLE', 'true'],          // dialect relay
  ['code', 'true'],                        // dialect relay: authorize refused
  ['CLIENT_ABORT', 'true'],                // dialect relay: client left during authorize (hp #1046)
  ['MODEL_REJECTED', 'true'],              // dialect relay: routing model refused after authorize (hp #1046)
  ['MODEL_REJECTED_PRIVATE_PATH', 'true'], // dialect relay: private/* refused, never relayed to OpenRouter
  ['FREE_MODEL_UNAUTHORIZED', 'true'],     // dialect relay: free alias without hp's is_free, refused (Oct 17-19 reports)
  ['PII_DETECTOR_FAILED', 'true'],         // dialect relay pii: fails closed before the model, no settle
  ['CLIENT_ABORT', 'true'],                // dialect relay pii: client left during detection, no settle
  ['MODERATION_BLOCKED', 'true'],          // dialect relay: lab moderation in enforce, refused before any upstream (hp ADR 0005)
  ['CLIENT_ABORT', 'true'],                // dialect relay abandonBeforeUpstream: client gone before a send (hp #1139 phase 2), no settle
  ['UPSTREAM_UNREACHABLE', 'false'],       // dialect relay: a direct candidate refused by the family binding, next is tried (hp #1139 phase 2)
  ['UPSTREAM_ERROR_STATUS', 'true'],       // dialect relay: a lab's policy refusal is the answer, no settle
  ['MODEL_REJECTED', 'true'],              // dialect relay: direct-only model refused 400, no settle; releases the hold (#496)
  ['UPSTREAM_UNREACHABLE', 'true'],        // dialect relay: direct-only model, its one candidate skipped or failed, refused at the terminal (hp #1220)
  ['UPSTREAM_UNREACHABLE', 'true'],        // dialect relay: OpenRouter unreachable
  ['UPSTREAM_ERROR_STATUS', 'true'],       // dialect relay: a refused request never settles
  ['UPSTREAM_ERROR_STATUS', 'true'],       // dialect relay: the same refusal, once its body named billing on OUR account (PROVIDER_ACCOUNT)
  ['d.usageMissingCode', 'false'],         // served, unpriced; settles from counts (the dialect's code)
  ['STREAM_FAILED', 'false'],              // dialect relay pii: answer could not be restored, settles
  ['STREAM_FAILED', 'false'],              // dialect relay: in-band error event, settles
  ['STREAM_FAILED', 'false'],              // dialect relay: ended before the terminal event, settles
  ['STREAM_FAILED', 'false'],              // dialect relay: socket error mid-stream, settles
  ['UPSTREAM_UNREACHABLE', 'true'],        // relay: no route to the private router
  ['code', 'true'],                        // relay authorize refused
  ['REQUEST_UNREADABLE', 'true'],          // relay: plaintext body after authorize, no settle (hp #1046)
  ['CLIENT_ABORT', 'true'],                // relay: client left before the router answered, cancelled, no settle
  ['REQUEST_UNREADABLE', 'true'],          // relay body unreadable, no settle
  ['UPSTREAM_UNREACHABLE', 'true'],
  ['UPSTREAM_ERROR_STATUS', 'true'],       // non-2xx never settles
  ['TINFOIL_USAGE_MISSING', 'false'],      // settles with zero counts
  ['CLIENT_ABORT', 'false'],               // 2xx only: a non-2xx already sent its one final report
  ['STREAM_FAILED', 'false'],              // 2xx only, settles
  ['INTERNAL_ERROR', null],                // handler threw: fields come from the handler context
  ['INTERNAL_ERROR', null],                // messages dispatch (#275)
  ['INTERNAL_ERROR', null],                // responses dispatch (#280)
  ['INTERNAL_ERROR', null],                // speech dispatch (#397)
  ['INTERNAL_ERROR', null],
  ['INTERNAL_ERROR', null],
];

test('every report site declares terminal per its branch', () => {
  const got = callSites().map((s) => [s.code, s.terminal]);
  assert.deepEqual(got, EXPECTED);
});

test('every query report site names its request settle_id', () => {
  for (const s of callSites()) {
    if (s.terminal === null) continue; // passthrough events and handler-context sites
    assert.match(s.args, /\bsettle_id\b/, `${s.code} report is missing settle_id`);
  }
});

test('the relay settles exactly when its reports say not final', () => {
  assert.match(SRC, /const relaySettles = statusCode >= 200 && statusCode < 300;/);
  assert.match(SRC, /if \(!relaySettles\) return;/);
});

test('each handler marks settling as started before it settles', () => {
  // chat: first statement of settleNow; decisions: right before its settle;
  // relay: right after the non-2xx guard. The wrapper reads the flag to decide
  // whether an unanticipated throw was the request's final failure.
  assert.match(SRC, /const settleNow = \(\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*ctx\.settleStarted = true;/);
  assert.match(SRC, /ctx\.settleStarted = true;\n\s*reportSettlement\(\{/);
  assert.match(SRC, /if \(!relaySettles\) return;\n\s*ctx\.settleStarted = true;/);
  // messages (#275): first statement of its settleNow, like chat.
  assert.equal(SRC.match(/const settleNow = \(\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*ctx\.settleStarted = true;/g).length, 2);
  // speech (#397): right before its settle, like decisions.
  assert.equal(SRC.match(/ctx\.settleStarted = true;\n\s*reportSettlement\(\{/g).length, 2);
  assert.equal(SRC.match(/ctx\.settleStarted = true;/g).length, 5);
  assert.equal(SRC.match(/e\.reportFields = handlerFailureFields\(ctx, /g).length, 5);
});

test('every settle carries the failure_code its handler recorded', () => {
  // The chat and dialect-relay settles go through settleWithModeration, which
  // adds the moderation result when the request had one (hp ADR 0005).
  const settles = SRC.match(/(?:reportSettlement\(\{|settleWithModeration\(\{)[\s\S]*?\n\s*\}(?:, moderation)?\);/g);
  assert.equal(settles.length, 5);
  assert.equal(SRC.match(/settleWithModeration\(\{/g).length, 2);
  for (const body of settles) assert.match(body, /failure_code: settleFailureCode,/);
});

test('failure_code is set on exactly the fail-and-settle branches', () => {
  const sets = [...SRC.matchAll(/settleFailureCode (\?\?=|=) ([A-Z_.]+);/g)].map((m) => m[2]);
  assert.deepEqual(sets, [
    'ERROR_CODES.UPSTREAM_ERROR_STATUS', // chat: passed-through upstream error
    'ERROR_CODES.STREAM_FAILED',         // chat: pii answer could not be restored
    'ERROR_CODES.STREAM_FAILED',         // chat: an assembled non-streaming answer was an error object (#411)
    'ERROR_CODES.UPSTREAM_ERROR_STATUS', // chat: a non-streaming translated answer was the error envelope (hp #1159)
    'ERROR_CODES.UPSTREAM_ERROR_STATUS', // chat: an assembled answer carried the upstream's in-band error beside a partial completion (#411)
    'ERROR_CODES.STREAM_FAILED',         // chat: broke mid-stream
    'RESPONSE_SEAL_FAILED',              // decisions: answer could not be sealed back
    'ERROR_CODES.STREAM_FAILED',         // speech: a later chunk could not be built (no tunnel/key or unattested)
    'ERROR_CODES.STREAM_FAILED',         // speech: re-attestation failed mid-way
    'ERROR_CODES.STREAM_FAILED',         // speech: a later chunk unreachable
    'ERROR_CODES.UPSTREAM_ERROR_STATUS', // speech: a later chunk refused by the provider
    'RESPONSE_SEAL_FAILED',              // speech: a later chunk could not be sealed back
    'ERROR_CODES.STREAM_FAILED',         // speech: a later chunk broke mid-stream
    'ERROR_CODES.STREAM_FAILED',         // dialect relay: pii answer could not be restored
    'ERROR_CODES.UPSTREAM_ERROR_STATUS', // messages: the upstream's in-band error event
    'ERROR_CODES.STREAM_FAILED',         // messages: ended before message_stop
    'ERROR_CODES.STREAM_FAILED',         // messages: socket error mid-stream
    'ERROR_CODES.STREAM_FAILED',         // relay: 2xx broke mid-stream
  ]);
  // The decisions sealing failure is set in the catch that answers 502.
  assert.match(SRC, /decisions response sealing failed[^\n]*\n\s*settleFailureCode = RESPONSE_SEAL_FAILED;/);
  // The relay only records it when the answer settles at all.
  assert.match(SRC, /if \(relaySettles\) \{\n\s*settleFailureCode \?\?= ERROR_CODES\.STREAM_FAILED;/);
});
