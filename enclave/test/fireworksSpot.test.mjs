// Fireworks Spot (fireworksSpot.mjs): the id rules, the first-token deadline,
// the provider binding and the model-echo rewrite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIREWORKS_SPOT_PROVIDER,
  FIREWORKS_SPOT_ROUTER_RE,
  FIRST_TOKEN_DEADLINE_CEIL_MS,
  FIRST_TOKEN_DEADLINE_CLASS,
  FIRST_TOKEN_DEADLINE_FLOOR_MS,
  echoedModelIds,
  fireworksSpotBaseModel,
  firstTokenDeadlineMs,
} from '../src/fireworksSpot.mjs';
import { PROVIDER_BINDINGS, checkProviderBinding } from '../src/upstreamBinding.mjs';
import { directResponseRewriter } from '../src/rebrand.mjs';
import { FIREWORKS_WIRE_PROVIDERS, ZDR_DIRECT_PROVIDERS, IMAGE_DIRECT_PROVIDERS, isZdrRow } from '../src/eligibility.mjs';
import { ROUTE_PROVIDERS, sanitizeTrace } from '../src/trace.mjs';

const STANDARD = 'accounts/fireworks/models/deepseek-v4p1-flash';
const SPOT = 'accounts/fireworks/routers/deepseek-v4p1-flash-spot';
const SLUG = 'deepseek/deepseek-v4.1-flash';
const POLICY = { base_ms: 4000, per_1k_input_tokens_ms: 200, per_output_token_ms: 25, assumed_output_tokens: 2048, max_ms: 180000 };
const cand = (extra = {}) => ({
  provider: FIREWORKS_SPOT_PROVIDER, api_style: 'openai', host: 'api.fireworks.ai',
  path: '/inference/v1/chat/completions', key_ref: 'fireworks', upstream_model: SPOT, or_slug: SLUG,
  first_token_deadline: POLICY, ...extra,
});

test('a Spot router id maps to the Standard model it answers under; nothing else does', () => {
  assert.equal(fireworksSpotBaseModel(SPOT), STANDARD);
  assert.equal(fireworksSpotBaseModel('accounts/fireworks/routers/deepseek-v4p1-flash-1017-spot'), 'accounts/fireworks/models/deepseek-v4p1-flash-1017');
  for (const id of [STANDARD, 'accounts/fireworks/routers/glm-5p3-fast', 'accounts/fireworks/routers/glm-5p3-flash-flex',
    'accounts/other/routers/x-spot', 'accounts/fireworks/routers/-spot', `${SPOT}/x`, `x${SPOT}`, `${SPOT}\n`, '', null, undefined, 7, {}]) {
    assert.equal(fireworksSpotBaseModel(id), undefined, String(id));
  }
  assert.equal(FIREWORKS_SPOT_ROUTER_RE.test(SPOT), true);
});

test('echoedModelIds: only a Spot candidate answers under another id', () => {
  assert.deepEqual(echoedModelIds(FIREWORKS_SPOT_PROVIDER, SPOT), [STANDARD]);
  assert.deepEqual(echoedModelIds('fireworks', SPOT), []);
  assert.deepEqual(echoedModelIds('fireworks', STANDARD), []);
  assert.deepEqual(echoedModelIds(FIREWORKS_SPOT_PROVIDER, STANDARD), []);
  assert.deepEqual(echoedModelIds(undefined, undefined), []);
});

test('the response rewriter hides both the router id and the Standard id a Spot answer names', () => {
  const r = directResponseRewriter(SPOT, SLUG, echoedModelIds(FIREWORKS_SPOT_PROVIDER, SPOT));
  const out = Buffer.concat([
    r.feed(Buffer.from(`data: {"model":"${STANDARD}","x":1}\n\ndata: {"model":"accounts/fireworks/rou`)),
    r.feed(Buffer.from(`ters/deepseek-v4p1-flash-spot"}\n\n`)),
    r.finish(),
  ]).toString('utf8');
  assert.equal(out, `data: {"model":"${SLUG}","x":1}\n\ndata: {"model":"${SLUG}"}\n\n`);
  assert.equal(out.includes('accounts/fireworks'), false);
});

test('the response rewriter is unchanged for a candidate with no echoed id', () => {
  const r = directResponseRewriter(STANDARD, SLUG);
  const out = Buffer.concat([r.feed(Buffer.from(`{"model":"${STANDARD}"}`)), r.finish()]).toString('utf8');
  assert.equal(out, `{"model":"${SLUG}"}`);
  // A repeated or empty echoed id adds nothing and breaks nothing.
  const dup = directResponseRewriter(STANDARD, SLUG, [STANDARD, '', undefined]);
  assert.equal(Buffer.concat([dup.feed(Buffer.from(STANDARD)), dup.finish()]).toString('utf8'), SLUG);
});

test('provider binding: a Spot candidate is the Fireworks host and key, and a Spot router id', () => {
  assert.deepEqual(checkProviderBinding(cand()), { allowed: true });
  assert.equal(PROVIDER_BINDINGS['fireworks-spot'].key_ref, 'fireworks');
  // Naming the Standard model under the Spot provider would be served at
  // Standard and settled as Spot: refused.
  assert.equal(checkProviderBinding(cand({ upstream_model: STANDARD })).allowed, false);
  assert.equal(checkProviderBinding(cand({ upstream_model: 'accounts/fireworks/routers/glm-5p3-fast' })).allowed, false);
  assert.equal(checkProviderBinding(cand({ upstream_model: undefined })).allowed, false);
  assert.equal(checkProviderBinding(cand({ host: 'api.venice.ai' })).allowed, false);
  assert.equal(checkProviderBinding(cand({ key_ref: 'openrouter' })).allowed, false);
  assert.equal(checkProviderBinding(cand({ api_style: 'anthropic' })).allowed, false);
  // The Standard provider is not narrowed by this: it still names any model.
  assert.deepEqual(checkProviderBinding({ ...cand({ provider: 'fireworks', upstream_model: STANDARD }) }), { allowed: true });
});

test('Spot is on the Fireworks wire, zero data retention, traceable, and not an image provider', () => {
  assert.equal(FIREWORKS_WIRE_PROVIDERS.has('fireworks-spot'), true);
  assert.equal(ZDR_DIRECT_PROVIDERS.has('fireworks-spot'), true);
  assert.equal(isZdrRow({ provider: 'fireworks-spot' }), true);
  assert.equal(isZdrRow({ provider: 'fireworks-spot', zdr: false }), false);
  assert.equal(ROUTE_PROVIDERS.includes('fireworks-spot'), true);
  // Not probed with an image on a Spot router: such a request goes to Standard.
  assert.equal(IMAGE_DIRECT_PROVIDERS.has('fireworks-spot'), false);
});

test('first-token deadline: none without a usable policy', () => {
  const body = { stream: true };
  assert.equal(firstTokenDeadlineMs(cand({ first_token_deadline: undefined }), body, 4000), undefined);
  assert.equal(firstTokenDeadlineMs({ provider: 'fireworks' }, body, 4000), undefined);
  for (const bad of [null, 'x', 5, [], { base_ms: 0 }, { base_ms: -1 }, { base_ms: 'x' }, { base_ms: NaN }, { base_ms: Infinity }, {}]) {
    assert.equal(firstTokenDeadlineMs(cand({ first_token_deadline: bad }), body, 4000), undefined, JSON.stringify(bad));
  }
  assert.equal(firstTokenDeadlineMs(undefined, body, 4000), undefined);
});

test('first-token deadline: a streaming request grows with the prompt only', () => {
  // 4000 bytes ≈ 1000 tokens → 4000 + 200.
  assert.equal(firstTokenDeadlineMs(cand(), { stream: true, max_tokens: 4096 }, 4000), 4200);
  // 400 KB ≈ 100k tokens → 4000 + 20000.
  assert.equal(firstTokenDeadlineMs(cand(), { stream: true }, 400_000), 24_000);
  assert.equal(firstTokenDeadlineMs(cand(), { stream: true }, 0), 4000);
  assert.equal(firstTokenDeadlineMs(cand(), { stream: true }, undefined), 4000);
});

test('first-token deadline: a non-streaming request also covers the output it may generate', () => {
  // Declared cap: 4000 + 200 + 100 × 25.
  assert.equal(firstTokenDeadlineMs(cand(), { max_tokens: 100 }, 4000), 6700);
  assert.equal(firstTokenDeadlineMs(cand(), { stream: false, max_completion_tokens: 100 }, 4000), 6700);
  // The larger of the two caps.
  assert.equal(firstTokenDeadlineMs(cand(), { max_tokens: 10, max_completion_tokens: 100 }, 4000), 6700);
  // No cap declared: the policy's assumed output (2048 × 25).
  assert.equal(firstTokenDeadlineMs(cand(), {}, 4000), 4000 + 200 + 51_200);
  assert.equal(firstTokenDeadlineMs(cand(), { max_tokens: 0 }, 4000), 4000 + 200 + 51_200);
  assert.equal(firstTokenDeadlineMs(cand(), { max_tokens: 'x' }, 4000), 4000 + 200 + 51_200);
});

test('first-token deadline: clamped to the measured floor and ceiling, and to the policy maximum', () => {
  assert.equal(firstTokenDeadlineMs(cand({ first_token_deadline: { base_ms: 1 } }), { stream: true }, 0), FIRST_TOKEN_DEADLINE_FLOOR_MS);
  assert.equal(firstTokenDeadlineMs(cand({ first_token_deadline: { base_ms: 10_000_000 } }), { stream: true }, 0), FIRST_TOKEN_DEADLINE_CEIL_MS);
  assert.equal(firstTokenDeadlineMs(cand({ first_token_deadline: { ...POLICY, max_ms: 10_000 } }), { stream: true }, 4_000_000), 10_000);
  // A policy maximum under the floor does not go under it.
  assert.equal(firstTokenDeadlineMs(cand({ first_token_deadline: { base_ms: 5000, max_ms: 10 } }), { stream: true }, 0), FIRST_TOKEN_DEADLINE_FLOOR_MS);
  // Nonsense allowances count as 0.
  assert.equal(firstTokenDeadlineMs(cand({ first_token_deadline: { base_ms: 5000, per_1k_input_tokens_ms: -9, per_output_token_ms: 'x' } }), {}, 4000), 5000);
});

test('a candidate dropped at its deadline is traced under its own class, with no status', () => {
  const { route } = sanitizeTrace({
    route: {
      chosen: 'fireworks',
      failed: [{ provider: 'fireworks-spot', status: undefined, class: FIRST_TOKEN_DEADLINE_CLASS }, { provider: 'fireworks-spot', status: 429 }],
    },
  });
  assert.deepEqual(route.failed, [
    { provider: 'fireworks-spot', class: 'deadline' },
    { provider: 'fireworks-spot', status: 429, class: 'http_4xx' },
  ]);
});
