// The spend cap bounds the OUTPUT a request can ask for: the per-choice
// length (max_tokens / max_completion_tokens) AND the number of choices (`n`).
// Before Oct 2026 only the length was clamped, so `n` multiplied the cap
// (Oct 17-19 security reports: Malik Werkudhara, Risky Dwi Saputra).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySpendCap, dropShadowedReasoningEffort, fitThinkingBudget, THINKING_MIN_BUDGET_TOKENS } from '../src/routing.mjs';
import { clampThinkingBudget } from '../src/messages.mjs';
import { createTraceRecorder } from '../src/trace.mjs';

const CAP = 100;

test('length: max_tokens is clamped to the cap, as before', () => {
  const p = { max_tokens: 4000 };
  assert.deepEqual(applySpendCap(p, CAP), { n: undefined });
  assert.equal(p.max_tokens, 100);
  assert.equal('n' in p, false, 'no n was sent, none is added');
});

test('length: max_completion_tokens-only body keeps its own field', () => {
  const p = { max_completion_tokens: 4000 };
  applySpendCap(p, CAP);
  assert.equal(p.max_completion_tokens, 100);
  assert.equal(p.max_tokens, undefined);
});

test('length: both fields present are both clamped; neither present gets max_tokens = cap', () => {
  const both = { max_tokens: 500, max_completion_tokens: 600 };
  applySpendCap(both, CAP);
  assert.deepEqual(both, { max_tokens: 100, max_completion_tokens: 100 });
  const neither = {};
  applySpendCap(neither, CAP);
  assert.deepEqual(neither, { max_tokens: 100 });
});

test('n: a request at the full cap gets exactly one completion', () => {
  const p = { max_tokens: 4000, n: 8 };
  assert.deepEqual(applySpendCap(p, CAP), { n: 1 });
  assert.deepEqual(p, { max_tokens: 100, n: 1 });
});

test('n: survives only within the headroom the cap leaves (floor division)', () => {
  const p = { max_tokens: 30, n: 8 };
  assert.deepEqual(applySpendCap(p, CAP), { n: 3 });
  assert.deepEqual(p, { max_tokens: 30, n: 3 }, '3 * 30 = 90 <= 100; 4 * 30 would not fit');
});

test('n: left alone when n * length already fits', () => {
  const p = { max_tokens: 20, n: 5 };
  assert.deepEqual(applySpendCap(p, CAP), { n: undefined });
  assert.deepEqual(p, { max_tokens: 20, n: 5 });
});

test('n: bounded against the max_completion_tokens-only body too (no NaN)', () => {
  const p = { max_completion_tokens: 50, n: 8 };
  assert.deepEqual(applySpendCap(p, CAP), { n: 2 });
  assert.deepEqual(p, { max_completion_tokens: 50, n: 2 });
});

test('n: no length sent means the cap is the per-choice length, so n becomes 1', () => {
  const p = { n: 8 };
  assert.deepEqual(applySpendCap(p, CAP), { n: 1 });
  assert.deepEqual(p, { max_tokens: 100, n: 1 });
});

test('n: values that are not positive integers are dropped, not forwarded for coercion', () => {
  for (const bad of [0, -1, '8', 2.5, null, true, {}]) {
    const p = { max_tokens: 10, n: bad };
    assert.deepEqual(applySpendCap(p, CAP), { n: undefined }, `n=${JSON.stringify(bad)}`);
    assert.equal('n' in p, false, `n=${JSON.stringify(bad)} is removed`);
  }
  const one = { max_tokens: 10, n: 1 };
  applySpendCap(one, CAP);
  assert.equal(one.n, 1, 'an explicit 1 is kept verbatim');
});

test('trace: the bounded n is recorded beside the cap, only when it was reduced', () => {
  const rec = createTraceRecorder({ now: () => 0 });
  rec.setMaxTokensCap({ applied: true, cap: CAP });
  assert.equal('max_tokens_cap_n' in rec.build(), false);
  rec.setMaxTokensCap({ applied: true, cap: CAP, n: 3 });
  assert.equal(rec.build().max_tokens_cap_n, 3);
  rec.setMaxTokensCap({ applied: true, cap: CAP, n: 0 });
  assert.equal('max_tokens_cap_n' in rec.build(), false, 'a non-positive value is not a bound');
});

// Reasoning budget (Dec 2026): a binding cap must not leave an explicit
// `reasoning.max_tokens` at or above the length it just set. Same rule as
// `/v1/messages` (clampThinkingBudget): budget < max_tokens, at least 1024,
// else no budget at all.
const BIG_CAP = 6000;

test('reasoning budget: a binding cap clamps a budget that no longer fits to cap - 1', () => {
  const p = { max_tokens: 32000, reasoning: { max_tokens: 16000, exclude: true } };
  applySpendCap(p, BIG_CAP);
  assert.deepEqual(p, { max_tokens: 6000, reasoning: { max_tokens: 5999, exclude: true } });
  const equal = { max_completion_tokens: 32000, reasoning: { max_tokens: 6000 } };
  applySpendCap(equal, BIG_CAP);
  assert.deepEqual(equal, { max_completion_tokens: 6000, reasoning: { max_tokens: 5999 } }, 'a budget AT the capped length does not fit either');
});

test('reasoning budget: a binding cap leaves a budget that still fits alone', () => {
  const reasoning = { max_tokens: 2000 };
  const p = { max_tokens: 32000, reasoning };
  applySpendCap(p, BIG_CAP);
  assert.deepEqual(p, { max_tokens: 6000, reasoning: { max_tokens: 2000 } });
  assert.equal(p.reasoning, reasoning, 'the object is not even copied');
});

test('reasoning budget: a cap too small for the minimum budget removes the budget, keeps the rest', () => {
  const p = { max_tokens: 32000, reasoning: { max_tokens: 16000, exclude: true } };
  applySpendCap(p, 1024); // 1023 < THINKING_MIN_BUDGET_TOKENS
  assert.deepEqual(p, { max_tokens: 1024, reasoning: { exclude: true } });
  const only = { max_tokens: 4000, reasoning: { max_tokens: 2000 } };
  applySpendCap(only, CAP);
  assert.deepEqual(only, { max_tokens: 100, reasoning: {} });
  const edge = { max_tokens: 4000, reasoning: { max_tokens: 2000 } };
  applySpendCap(edge, 1025);
  assert.deepEqual(edge, { max_tokens: 1025, reasoning: { max_tokens: 1024 } }, 'the minimum budget itself fits under 1025');
});

test('reasoning budget: removing the budget does not bring back the legacy reasoning_effort it shadowed', () => {
  // As sent, the object wins and `reasoning_effort` is ignored. Left in place
  // after the budget is removed, it would become the request's directive.
  const p = { max_tokens: 32000, reasoning: { max_tokens: 16000 }, reasoning_effort: 'high' };
  applySpendCap(p, 1024);
  assert.deepEqual(p, { max_tokens: 1024, reasoning: {} });
  const upstream = structuredClone(p);
  dropShadowedReasoningEffort(upstream);
  assert.deepEqual(upstream, { max_tokens: 1024, reasoning: {} }, 'the composed OpenRouter body asks for no reasoning');
  // A budget that is fitted, not removed, still shadows it: the precedence
  // step drops the legacy field on the OpenRouter leg as for any body.
  const fitted = { max_tokens: 32000, reasoning: { max_tokens: 16000 }, reasoning_effort: 'high' };
  applySpendCap(fitted, 6000);
  assert.deepEqual(fitted, { max_tokens: 6000, reasoning: { max_tokens: 5999 }, reasoning_effort: 'high' });
  dropShadowedReasoningEffort(fitted);
  assert.deepEqual(fitted, { max_tokens: 6000, reasoning: { max_tokens: 5999 } });
  // The object's own effort is the caller's live directive and stays.
  const own = { max_tokens: 32000, reasoning: { effort: 'low', max_tokens: 16000 }, reasoning_effort: 'high' };
  applySpendCap(own, 1024);
  assert.deepEqual(own, { max_tokens: 1024, reasoning: { effort: 'low' } });
});

test('reasoning budget: a non-binding cap changes nothing, even a budget above the caller\'s own length', () => {
  for (const body of [
    { max_tokens: 4000, reasoning: { max_tokens: 2000 } },
    { max_tokens: 4000, reasoning: { max_tokens: 8000 } }, // the caller's own mistake, theirs to fix
    { max_tokens: 6000, reasoning: { max_tokens: 6000 } }, // cap === requested: nothing was lowered
    { max_completion_tokens: 4000, reasoning: { effort: 'high', max_tokens: 9000 } },
  ]) {
    const p = structuredClone(body);
    assert.deepEqual(applySpendCap(p, BIG_CAP), { n: undefined });
    assert.deepEqual(p, body, JSON.stringify(body));
  }
});

test('reasoning budget: no length sent means the cap sets it, so the budget is fitted under it', () => {
  const p = { reasoning: { max_tokens: 16000 } };
  applySpendCap(p, BIG_CAP);
  assert.deepEqual(p, { max_tokens: 6000, reasoning: { max_tokens: 5999 } });
  const fits = { reasoning: { max_tokens: 2000 } };
  applySpendCap(fits, BIG_CAP);
  assert.deepEqual(fits, { max_tokens: 6000, reasoning: { max_tokens: 2000 } });
});

test('reasoning budget: effort, reasoning_effort and shapes without an integer budget are never touched', () => {
  for (const reasoning of [{ effort: 'high' }, { enabled: true }, {}, null, 'high', [16000], { max_tokens: '16000' }, { max_tokens: 16000.5 }, { max_tokens: null }]) {
    const p = { max_tokens: 32000, reasoning: structuredClone(reasoning), reasoning_effort: 'high' };
    applySpendCap(p, CAP);
    assert.deepEqual(p, { max_tokens: 100, reasoning, reasoning_effort: 'high' }, JSON.stringify(reasoning));
  }
  const both = { max_tokens: 32000, reasoning: { effort: 'high', max_tokens: 16000 } };
  applySpendCap(both, BIG_CAP);
  assert.deepEqual(both, { max_tokens: 6000, reasoning: { effort: 'high', max_tokens: 5999 } }, 'effort rides along unchanged');
});

test('fitThinkingBudget: the one rule both cap paths share', () => {
  assert.equal(fitThinkingBudget(2000, 6000), 2000);
  assert.equal(fitThinkingBudget(6000, 6000), 5999);
  assert.equal(fitThinkingBudget(9000, 1025), THINKING_MIN_BUDGET_TOKENS);
  assert.equal(fitThinkingBudget(9000, 1024), null);
  // clampThinkingBudget (/v1/messages) is the same rule on `thinking`.
  const fit = { max_tokens: 6000, thinking: { type: 'enabled', budget_tokens: 9000 } };
  clampThinkingBudget(fit);
  assert.deepEqual(fit.thinking, { type: 'enabled', budget_tokens: 5999 });
  const off = { max_tokens: 1024, thinking: { type: 'enabled', budget_tokens: 9000 } };
  clampThinkingBudget(off);
  assert.deepEqual(off.thinking, { type: 'disabled' });
  const kept = { max_tokens: 6000, thinking: { type: 'enabled', budget_tokens: 2000 } };
  clampThinkingBudget(kept);
  assert.deepEqual(kept.thinking, { type: 'enabled', budget_tokens: 2000 });
});
