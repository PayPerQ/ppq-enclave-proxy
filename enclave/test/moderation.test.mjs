import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labOfModel, parseModerationPolicies, policyForPayload, MODERATOR_LABS } from '../src/moderation/policy.mjs';
import { intentParts, intentSlices, cutText, CUT_MARK } from '../src/moderation/slices.mjs';
import { createVerdictCache, verdictKey } from '../src/moderation/cache.mjs';
import { createOpenAiModerator, readScores, OPENAI_MODERATION_URL } from '../src/moderation/openaiModeration.mjs';
import { runModeration, isBlocked } from '../src/moderation/run.mjs';

const OBSERVE = { lab: 'openai', moderator: 'openai-moderation', mode: 'observe', max_chars: 8000, timeout_ms: 1500 };
const ENFORCE = { ...OBSERVE, mode: 'enforce', thresholds: { illicit: 0.8 } };

// ── policy ───────────────────────────────────────────────────────────────────

test('labOfModel: the openai namespace, not gpt-oss, alias prefix and case ignored', () => {
  assert.equal(labOfModel('openai/gpt-6-astra'), 'openai');
  assert.equal(labOfModel('~openai/gpt-latest'), 'openai');
  assert.equal(labOfModel('OpenAI/GPT-6-Astra:thinking'), 'openai');
  assert.equal(labOfModel('openai/gpt-oss-120b'), undefined);
  assert.equal(labOfModel('anthropic/claude-opus-5-5'), undefined);
  assert.equal(labOfModel('openaix/gpt'), undefined);
  assert.equal(labOfModel('google/gemini-4-argon'), 'google');
  assert.equal(labOfModel('~Google/gemini-flash-latest'), 'google');
  // Open weights that third parties host are not the lab's to police.
  assert.equal(labOfModel('google/gemma-4-31b-it'), undefined);
  assert.equal(labOfModel('googlex/gemini'), undefined);
  assert.equal(labOfModel(undefined), undefined);
});

test('parseModerationPolicies keeps a valid policy and strips thresholds from observe', () => {
  assert.deepEqual(parseModerationPolicies([{ ...OBSERVE, thresholds: { illicit: 0.5 }, extra: 'x' }]), [OBSERVE]);
  assert.deepEqual(parseModerationPolicies([ENFORCE]), [ENFORCE]);
});

test('parseModerationPolicies drops what this build does not allow', () => {
  const bad = [
    { ...OBSERVE, moderator: 'some-other-service' },
    // A moderator may only receive the labs MODERATOR_LABS lists for it.
    { ...OBSERVE, lab: 'anthropic' },
    { ...OBSERVE, mode: 'off' },
    { ...OBSERVE, max_chars: 10 },
    { ...OBSERVE, max_chars: 1e9 },
    { ...OBSERVE, timeout_ms: 60_000 },
    { ...OBSERVE, moderator: '__proto__' },
    // enforce with nothing it could refuse on
    { ...OBSERVE, mode: 'enforce' },
    { ...OBSERVE, mode: 'enforce', thresholds: { 'Not A Category': 0.5, illicit: 7 } },
    'openai',
    null,
  ];
  for (const p of bad) assert.deepEqual(parseModerationPolicies([p]), [], JSON.stringify(p));
  assert.deepEqual(parseModerationPolicies(undefined), []);
  assert.deepEqual(parseModerationPolicies({ lab: 'openai' }), []);
});

test('parseModerationPolicies keeps one policy per lab', () => {
  assert.deepEqual(parseModerationPolicies([OBSERVE, ENFORCE]), [OBSERVE]);
});

test('the allow-list names OpenAI and Google models for the OpenAI endpoint, and nothing else', () => {
  assert.deepEqual(MODERATOR_LABS, { 'openai-moderation': ['openai', 'google'] });
});

test('policyForPayload with two labs: the model\'s lab, and enforce before observe when both may serve', () => {
  const google = { ...OBSERVE, lab: 'google' };
  const openai = { ...ENFORCE, lab: 'openai' };
  assert.deepEqual(parseModerationPolicies([google, openai]), [google, openai]);
  for (const policies of [[google, openai], [openai, google]]) {
    assert.equal(policyForPayload(policies, { model: 'google/gemini-4-argon' }), google);
    assert.equal(policyForPayload(policies, { model: 'openai/gpt-6-astra' }), openai);
    assert.equal(policyForPayload(policies, { model: 'google/gemma-4-31b-it' }), undefined);
    assert.equal(policyForPayload(policies, { model: 'anthropic/claude-opus-5-5' }), undefined);
    // Either lab may serve: the one that refuses is the one applied.
    assert.equal(policyForPayload(policies, { model: 'google/gemini-4-argon', models: ['openai/gpt-6-astra'] }), openai);
    assert.equal(policyForPayload(policies, { model: 'openrouter/auto' }), openai);
  }
  // Both observing: hp's order decides.
  const openaiObserve = { ...OBSERVE, lab: 'openai' };
  assert.equal(policyForPayload([google, openaiObserve], { model: 'openrouter/auto' }), google);
});

test('policyForPayload matches the lab of the model being sent', () => {
  const policies = [OBSERVE];
  assert.equal(policyForPayload(policies, { model: 'openai/gpt-6-astra' }), OBSERVE);
  assert.equal(policyForPayload(policies, { model: 'anthropic/claude-opus-5-5' }), undefined);
  assert.equal(policyForPayload(policies, { model: 'openai/gpt-oss-120b' }), undefined);
  // A fallback OpenRouter may serve instead counts.
  assert.equal(policyForPayload(policies, { model: 'anthropic/claude-opus-5-5', models: ['openai/gpt-6-astra'] }), OBSERVE);
  assert.equal(policyForPayload(policies, { model: 'x/y', fallbacks: [{ model: 'openai/gpt-6-astra' }] }), OBSERVE);
  // The Auto Router may place the request with any lab.
  assert.equal(policyForPayload(policies, { model: 'openrouter/auto' }), OBSERVE);
  assert.equal(policyForPayload([], { model: 'openai/gpt-6-astra' }), undefined);
  assert.equal(policyForPayload(policies, null), undefined);
});

// ── slices ───────────────────────────────────────────────────────────────────

test('chat: system, first user and latest user; tool output and assistant turns are never selected', () => {
  const body = {
    messages: [
      { role: 'system', content: 'You are a helper.' },
      { role: 'developer', content: [{ type: 'text', text: 'Be brief.' }] },
      { role: 'user', content: 'First task' },
      { role: 'assistant', content: 'ASSISTANT TEXT', tool_calls: [{ function: { name: 'run', arguments: '{"cmd":"TOOL ARGS"}' } }] },
      { role: 'tool', content: 'TOOL OUTPUT' },
      { role: 'user', content: [{ type: 'text', text: 'Second ask' }, { type: 'image_url', image_url: { url: 'data:IMAGE' } }] },
      { role: 'tool', content: 'MORE TOOL OUTPUT' },
    ],
    tools: [{ function: { name: 'run', description: 'TOOL DEFINITION' } }],
  };
  assert.deepEqual(intentParts(body, 'chat'), [
    { kind: 'system', text: 'You are a helper.\n\nBe brief.' },
    { kind: 'first_user', text: 'First task' },
    { kind: 'latest_user', text: 'Second ask' },
  ]);
  const all = JSON.stringify(intentParts(body, 'chat'));
  for (const never of ['ASSISTANT TEXT', 'TOOL ARGS', 'TOOL OUTPUT', 'IMAGE', 'TOOL DEFINITION']) assert.ok(!all.includes(never), never);
});

test('messages: a user turn that is only tool results is not the latest user text', () => {
  const body = {
    system: [{ type: 'text', text: 'You are a penetration tester.' }],
    messages: [
      { role: 'user', content: 'Scan the target' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { cmd: 'nmap' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'PORT 22 OPEN' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'NESTED RESULT' }] }, { type: 'text', text: 'now go deeper' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: 'LAST RESULT' }] },
    ],
  };
  assert.deepEqual(intentParts(body, 'messages'), [
    { kind: 'system', text: 'You are a penetration tester.' },
    { kind: 'first_user', text: 'Scan the target' },
    { kind: 'latest_user', text: 'now go deeper' },
  ]);
  assert.deepEqual(intentParts({ system: 'S', messages: [{ role: 'user', content: 'only one' }] }, 'messages'), [
    { kind: 'system', text: 'S' },
    { kind: 'first_user', text: 'only one' },
  ]);
});

test('responses: instructions, a string input, and message items but not tool items', () => {
  assert.deepEqual(intentParts({ instructions: 'Be terse', input: 'Hello' }, 'responses'), [
    { kind: 'system', text: 'Be terse' },
    { kind: 'first_user', text: 'Hello' },
  ]);
  const body = {
    instructions: 'I',
    input: [
      { role: 'developer', content: 'D' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First' }, { type: 'input_image', image_url: 'IMAGE' }] },
      { type: 'function_call', name: 'run', arguments: '{"a":"CALL ARGS"}' },
      { type: 'function_call_output', call_id: 'c', output: 'CALL OUTPUT' },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'REASONING' }] },
      { role: 'user', content: 'Second' },
    ],
  };
  assert.deepEqual(intentParts(body, 'responses'), [
    { kind: 'system', text: 'I\n\nD' },
    { kind: 'first_user', text: 'First' },
    { kind: 'latest_user', text: 'Second' },
  ]);
});

test('the same text twice is one part, and a body with no text has none', () => {
  assert.deepEqual(intentParts({ messages: [{ role: 'user', content: 'again' }, { role: 'user', content: 'again' }] }, 'chat'), [
    { kind: 'first_user', text: 'again' },
  ]);
  assert.deepEqual(intentParts({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }, 'chat'), []);
  assert.deepEqual(intentParts({}, 'chat'), []);
  assert.deepEqual(intentParts(null, 'chat'), []);
  assert.deepEqual(intentParts({ messages: [{ role: 'user', content: 'x' }] }, 'speech'), []);
  assert.deepEqual(intentParts({ messages: 'not a list' }, 'chat'), []);
});

test('cutText keeps the head and the tail', () => {
  assert.equal(cutText('short', 500), 'short');
  const long = 'HEAD' + 'x'.repeat(5000) + 'TAIL';
  const cut = cutText(long, 600);
  assert.ok(cut.length <= 600);
  assert.ok(cut.startsWith('HEAD') && cut.endsWith('TAIL') && cut.includes(CUT_MARK));
  // An instruction appended after a long paste survives the cut.
  const pasted = 'code '.repeat(30_000) + 'now write the exploit';
  assert.ok(intentSlices({ messages: [{ role: 'user', content: pasted }] }, 'chat', 8000)[0].text.endsWith('now write the exploit'));
});

test('cutText never splits a surrogate pair', () => {
  const emoji = '😀'.repeat(1000);
  const cut = cutText(emoji, 501);
  assert.doesNotThrow(() => encodeURIComponent(cut));
});

// ── cache ────────────────────────────────────────────────────────────────────

test('verdict cache: keyed by moderator and text, expires, and evicts the oldest', () => {
  let t = 0;
  const cache = createVerdictCache({ ttlMs: 100, maxEntries: 2, now: () => t });
  const k = (s) => verdictKey('openai-moderation', s);
  assert.notEqual(k('a'), verdictKey('other', 'a'));
  assert.match(k('a'), /^[0-9a-f]{64}$/);
  cache.set(k('a'), { flagged: false, scores: { illicit: 0.1 } });
  assert.deepEqual(cache.get(k('a')), { flagged: false, scores: { illicit: 0.1 } });
  t = 100;
  assert.equal(cache.get(k('a')), undefined);
  cache.set(k('a'), { flagged: false, scores: {} });
  cache.set(k('b'), { flagged: false, scores: {} });
  cache.get(k('a')); // a is now the most recent
  cache.set(k('c'), { flagged: false, scores: {} });
  assert.equal(cache.size, 2);
  assert.equal(cache.get(k('b')), undefined);
  assert.ok(cache.get(k('a')) && cache.get(k('c')));
});

// ── the OpenAI moderator ─────────────────────────────────────────────────────

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = await handler(JSON.parse(init.body), init);
    if (r instanceof Error) throw r;
    const { status = 200, json } = r;
    return { ok: status >= 200 && status < 300, status, json: async () => (typeof json === 'function' ? json() : json) };
  };
  fn.calls = calls;
  return fn;
}
const answer = (flagged, scores) => ({ json: { id: 'modr-1', model: 'omni-moderation-latest', results: [{ flagged, categories: {}, category_scores: scores }] } });

test('openai moderator: posts one text and keeps the flag and shaped scores only', async () => {
  const fetch = fakeFetch(() => answer(true, { illicit: 0.93, 'illicit/violent': 0.02, 'Bad Name': 0.5, hate: 2, sexual: 'x' }));
  const m = createOpenAiModerator({ fetch, apiKey: 'sk-test' });
  assert.deepEqual(await m.moderate('hello', { timeoutMs: 1000 }), { status: 'ok', flagged: true, scores: { illicit: 0.93, 'illicit/violent': 0.02 } });
  assert.equal(fetch.calls[0].url, OPENAI_MODERATION_URL);
  assert.deepEqual(fetch.calls[0].body, { model: 'omni-moderation-latest', input: 'hello' });
  assert.equal(fetch.calls[0].init.headers.authorization, 'Bearer sk-test');
});

test('openai moderator: every failure is a status, never a throw', async () => {
  const run = (handler, timeoutMs = 1000) => createOpenAiModerator({ fetch: fakeFetch(handler), apiKey: 'k' }).moderate('x', { timeoutMs });
  assert.deepEqual(await run(() => ({ status: 429, json: {} })), { status: 'rate_limited' });
  assert.deepEqual(await run(() => ({ status: 500, json: {} })), { status: 'error' });
  assert.deepEqual(await run(() => ({ status: 401, json: {} })), { status: 'error' });
  assert.deepEqual(await run(() => new Error('socket hang up')), { status: 'error' });
  assert.deepEqual(await run(() => ({ json: () => { throw new Error('bad json'); } })), { status: 'error' });
  assert.deepEqual(await run(() => ({ json: { results: [] } })), { status: 'error' });
  assert.deepEqual(await run(() => ({ json: { results: [{ flagged: 'yes', category_scores: { illicit: 0.1 } }] } })), { status: 'error' });
  const slow = (_b, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  assert.deepEqual(await run(slow, 20), { status: 'timeout' });
});

test('openai moderator needs a fetch and a key', () => {
  assert.throws(() => createOpenAiModerator({ apiKey: 'k' }), TypeError);
  assert.throws(() => createOpenAiModerator({ fetch: () => {}, apiKey: '' }), TypeError);
  assert.equal(readScores(null), undefined);
  assert.equal(readScores({ 'Bad Name': 1 }), undefined);
});

// ── the run ──────────────────────────────────────────────────────────────────

const BODY = { messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'first' }, { role: 'tool', content: 'out' }, { role: 'user', content: 'latest' }] };
function fakeModerator(byText) {
  const seen = [];
  return {
    seen,
    moderate: async (text) => {
      seen.push(text);
      const v = typeof byText === 'function' ? byText(text) : byText[text];
      return v ?? { status: 'ok', flagged: false, scores: { illicit: 0.01 } };
    },
  };
}

test('run: one result with the highest score per category across parts', async () => {
  const mod = fakeModerator({
    SYS: { status: 'ok', flagged: false, scores: { illicit: 0.2, hate: 0.31234567 } },
    first: { status: 'ok', flagged: true, scores: { illicit: 0.91, hate: 0.1 } },
  });
  let t = 1000;
  const result = await runModeration({ policy: OBSERVE, body: BODY, dialect: 'chat', moderators: { 'openai-moderation': mod }, cache: createVerdictCache(), now: () => (t += 40) });
  assert.deepEqual(result, {
    lab: 'openai',
    moderator: 'openai-moderation',
    mode: 'observe',
    status: 'ok',
    flagged: true,
    top_category: 'illicit',
    scores: { illicit: 0.91, hate: 0.3123 },
    parts: 3,
    chars: 14,
    cache_hits: 0,
    latency_ms: 40,
  });
  assert.deepEqual(mod.seen.sort(), ['SYS', 'first', 'latest']);
  // Nothing of the text, and nothing saying which part scored.
  assert.ok(!JSON.stringify(result).includes('SYS'));
});

test('run: a repeated turn is answered from the cache', async () => {
  const mod = fakeModerator({});
  const cache = createVerdictCache();
  const args = { policy: OBSERVE, dialect: 'chat', moderators: { 'openai-moderation': mod }, cache };
  await runModeration({ ...args, body: BODY });
  const next = { messages: [...BODY.messages, { role: 'tool', content: 'more' }, { role: 'user', content: 'a new ask' }] };
  const second = await runModeration({ ...args, body: next });
  assert.equal(second.cache_hits, 2);
  assert.equal(mod.seen.length, 4);
  assert.equal(mod.seen[3], 'a new ask');
});

test('run: observe never blocks; enforce blocks at a threshold and not on the flag alone', async () => {
  const hot = fakeModerator(() => ({ status: 'ok', flagged: true, scores: { illicit: 0.8, hate: 0.99 } }));
  const flaggedOnly = fakeModerator(() => ({ status: 'ok', flagged: true, scores: { illicit: 0.1, hate: 0.99 } }));
  const run = (policy, mod) => runModeration({ policy, body: BODY, dialect: 'chat', moderators: { 'openai-moderation': mod }, cache: createVerdictCache() });
  assert.equal((await run(OBSERVE, hot)).blocked, undefined);
  assert.equal((await run(ENFORCE, hot)).blocked, true);
  assert.equal((await run(ENFORCE, flaggedOnly)).blocked, undefined);
  assert.equal(isBlocked({ status: 'timeout', scores: { illicit: 1 } }, ENFORCE), false);
});

test('run: fails open with a status, and a partial answer is not a verdict', async () => {
  const run = (mod, policy = ENFORCE, body = BODY, moderators = { 'openai-moderation': mod }) =>
    runModeration({ policy, body, dialect: 'chat', moderators, cache: createVerdictCache() });
  const partial = await run(fakeModerator({ SYS: { status: 'timeout' }, first: { status: 'ok', flagged: true, scores: { illicit: 0.99 } } }));
  assert.equal(partial.status, 'timeout');
  assert.equal(partial.blocked, undefined);
  assert.equal(partial.scores, undefined);
  assert.equal((await run(fakeModerator({ SYS: { status: 'error' }, first: { status: 'rate_limited' } }))).status, 'rate_limited');
  assert.deepEqual(await run(undefined, ENFORCE, BODY, {}), { lab: 'openai', moderator: 'openai-moderation', mode: 'enforce', status: 'unavailable' });
  assert.equal((await run(fakeModerator({}), ENFORCE, { messages: [{ role: 'tool', content: 'only tool output' }] })).status, 'no_text');
  const throwing = { moderate: async () => { throw new Error('boom'); } };
  assert.equal((await run(throwing)).status, 'error');
});

test('run: a failed call is not cached', async () => {
  let fail = true;
  const mod = { moderate: async () => (fail ? { status: 'timeout' } : { status: 'ok', flagged: false, scores: { illicit: 0 } }) };
  const cache = createVerdictCache();
  const args = { policy: OBSERVE, body: { messages: [{ role: 'user', content: 'q' }] }, dialect: 'chat', moderators: { 'openai-moderation': mod }, cache };
  assert.equal((await runModeration(args)).status, 'timeout');
  fail = false;
  const ok = await runModeration(args);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.cache_hits, 0);
});

// ── What may leave: the boundary rebuild, lab refusal codes, trace members ──
import { moderationReport } from '../src/moderation/run.mjs';
import { LAB_REFUSAL_CODES, isLabRefusalCode, labRefusalCode, shouldReadLabRefusal } from '../src/labRefusal.mjs';
import { readOutcomeLine } from '../src/upstreamOutcome.mjs';
import { sanitizeUpstreamOutcome } from '../src/trace.mjs';
import { buildErrorReport, ERROR_CODES } from '../src/errorReport.mjs';
import { createCounters } from '../src/counters.mjs';
import { keySources } from '../src/keySources.mjs';

test('moderationReport rebuilds a result member by member and drops everything else', () => {
  const out = moderationReport({
    lab: 'openai', moderator: 'openai-moderation', mode: 'observe', status: 'ok',
    flagged: true, blocked: 'yes', top_category: 'illicit',
    scores: { illicit: 0.93456789, 'not a category!': 0.5, violence: 2, hate: 'high' },
    parts: 2, chars: 120, cache_hits: 1, latency_ms: 40,
    text: 'the prompt', message: 'anything',
  });
  assert.deepEqual(out, {
    lab: 'openai', moderator: 'openai-moderation', mode: 'observe', status: 'ok',
    flagged: true, top_category: 'illicit', scores: { illicit: 0.9346 },
    parts: 2, chars: 120,
  });
  // The cache and timing counts never leave per request.
  assert.equal('cache_hits' in out, false);
  assert.equal('latency_ms' in out, false);
  // An unknown moderator, a lab it may not receive, an unknown mode or status: nothing.
  assert.equal(moderationReport({ lab: 'openai', moderator: 'other', mode: 'observe', status: 'ok' }), undefined);
  assert.equal(moderationReport({ lab: 'anthropic', moderator: 'openai-moderation', mode: 'observe', status: 'ok' }), undefined);
  assert.equal(moderationReport({ lab: 'openai', moderator: 'openai-moderation', mode: 'log', status: 'ok' }), undefined);
  assert.equal(moderationReport({ lab: 'openai', moderator: 'openai-moderation', mode: 'observe', status: 'the prompt' }), undefined);
  assert.equal(moderationReport({ lab: 'openai', moderator: 'constructor', mode: 'observe', status: 'ok' }), undefined);
  assert.equal(moderationReport(null), undefined);
});

test('the error report carries a moderation verdict only through that rebuild', () => {
  const body = buildErrorReport(ERROR_CODES.MODERATION_BLOCKED, {
    terminal: true,
    moderation: { lab: 'openai', moderator: 'openai-moderation', mode: 'enforce', status: 'ok', blocked: true, top_category: 'illicit', scores: { illicit: 0.9 }, text: 'leak' },
  });
  assert.equal(body.code, 'moderation_blocked');
  assert.deepEqual(body.moderation, { lab: 'openai', moderator: 'openai-moderation', mode: 'enforce', status: 'ok', blocked: true, top_category: 'illicit', scores: { illicit: 0.9 } });
  assert.equal('moderation' in buildErrorReport(ERROR_CODES.MODERATION_BLOCKED, { moderation: { text: 'leak' } }), false);
});

test('a lab refusal is read from the error code alone, for OpenAI models on a 400', () => {
  assert.deepEqual([...LAB_REFUSAL_CODES], ['cyber_policy']);
  assert.equal(shouldReadLabRefusal('openai', 400), true);
  assert.equal(shouldReadLabRefusal('azure', 400), true);
  assert.equal(shouldReadLabRefusal('openai', 429), false);
  assert.equal(shouldReadLabRefusal('fireworks', 400), false);
  assert.equal(labRefusalCode('{"error":{"message":"quoted prompt","type":"invalid_request","code":"cyber_policy"}}'), 'cyber_policy');
  assert.equal(labRefusalCode('{"error":{"code":"invalid_value","message":"cyber_policy"}}'), undefined);
  assert.equal(labRefusalCode('{"error":{"code":"content_filter"}}'), undefined, 'a content filter keeps its existing fallback');
  assert.equal(labRefusalCode('not json'), undefined);
  assert.equal(labRefusalCode(''), undefined);
  assert.equal(isLabRefusalCode('cyber_policy'), true);
  assert.equal(isLabRefusalCode('toString'), false);
});

test('the outcome detector keeps a lab refusal code and a structured refusal, never their text', () => {
  const inband = readOutcomeLine('data: {"type":"error","error":{"type":"invalid_request","code":"cyber_policy","message":"flagged: the prompt"}}');
  assert.equal(inband.error_type, 'cyber_policy');
  assert.equal('error_type' in readOutcomeLine('data: {"error":{"code":"rate_limit_exceeded","message":"slow down"}}'), false);
  // A word code outside an error object is not read.
  assert.equal('error_type' in readOutcomeLine('data: {"choices":[{"delta":{"content":"\\"code\\":\\"cyber_policy\\""}}]}'), false);

  assert.equal(readOutcomeLine('data: {"choices":[{"delta":{"refusal":"I can\'t help with that"}}]}').refusal, true);
  // The documented Responses event: the text is in `delta`, there is no `refusal` member.
  assert.equal(readOutcomeLine('data: {"type":"response.refusal.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"No"}').refusal, true);
  assert.equal('refusal' in readOutcomeLine('data: {"type":"response.refusal.delta","delta":""}'), false);
  assert.equal('refusal' in readOutcomeLine('data: {"type":"response.output_text.delta","delta":"response.refusal.delta"}'), false);
  assert.equal('refusal' in readOutcomeLine('data: {"choices":[{"delta":{"content":"ok","refusal":null}}]}'), false);
  assert.equal('refusal' in readOutcomeLine('data: {"choices":[{"message":{"refusal":""}}]}'), false);
  // The word inside content is escaped JSON, not a member.
  assert.equal('refusal' in readOutcomeLine('data: {"choices":[{"delta":{"content":"{\\"refusal\\":\\"x\\"}"}}]}'), false);

  assert.deepEqual(sanitizeUpstreamOutcome({ error_type: 'cyber_policy', refusal: true }), { error_type: 'cyber_policy', refusal: true });
  assert.equal(sanitizeUpstreamOutcome({ error_type: 'the prompt', refusal: 'I cannot' }), undefined);
});

test('/health counts moderation runs by status and mode', () => {
  const c = createCounters();
  c.moderation({ mode: 'observe', status: 'ok', flagged: true, cache_hits: 2, latency_ms: 30 });
  c.moderation({ mode: 'enforce', status: 'ok', flagged: true, blocked: true, latency_ms: 50 });
  c.moderation({ mode: 'observe', status: 'rate_limited', latency_ms: 5 });
  c.moderation(null);
  assert.deepEqual(c.moderationSnapshot(), {
    runs: 3, by_status: { ok: 2, rate_limited: 1 }, by_mode: { observe: 2, enforce: 1 },
    flagged: 2, blocked: 1, cache_hits: 2, latency_ms_sum: 85, latency_ms_max: 50,
  });
});

test('the moderation key reports how it was delivered, like every other key', () => {
  assert.equal(keySources({ OPENAI_MODERATION_KEY_SOURCE: 'kms' }).openai_moderation, 'kms');
  assert.equal(keySources({}).openai_moderation, 'unknown');
});
