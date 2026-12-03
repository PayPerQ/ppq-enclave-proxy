// Two shapes Claude Code sends on /v1/messages, each behind an anthropic-beta:
// a message-level `output_config` (per-turn-control-*) and `tool_addition`
// content blocks (mid-conversation-tool-changes-* or inline-tools-*). Admitted
// for a provider on Anthropic's own wire, sent as is, and the candidate is
// skipped when the beta is missing (the upstream answers 400 without it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDirectEligibility, hasMessageOutputConfig, hasToolAdditionBlock, projectAllowedFields } from '../src/eligibility.mjs';
import { MESSAGES_DIALECT, missingBetaSkip, namesBeta } from '../src/messages.mjs';

const row = (provider, upstreamModelId = 'claude-opus-5-5') => ({ provider, upstreamModelId, serviceTier: '', supportsTools: true, supportsImageInput: true, enabled: true, enabledOverride: null });
const ANTHROPIC = row('anthropic');
const RESPAN = row('respan', 'anthropic/claude-opus-5-5');
const onMessages = (payload, r) => evaluateDirectEligibility({ payload, path: '/messages', modelSuffixes: [], row: r });

const USER = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
const TURN = { role: 'system', content: [{ type: 'text', text: 'Be terse.' }], output_config: { effort: 'medium' } };
const ADDITION = { type: 'tool_addition', tool: { type: 'tool_reference', name: 'get_weather' } };
const TOOLS_TURN = { role: 'system', content: [{ type: 'text', text: 'A tool was added.' }, ADDITION, { ...ADDITION, cache_control: { type: 'ephemeral', ttl: '1h' } }] };
const body = (...messages) => ({ model: 'anthropic/claude-opus-5.5', max_tokens: 100, messages: [USER, ...messages] });

const PER_TURN = 'claude-code-20250219,per-turn-control-2026-07-01';
const TOOL_CHANGES = 'claude-code-20250219, mid-conversation-tool-changes-2026-07-01';
const BOTH = `${PER_TURN},mid-conversation-tool-changes-2026-07-01`;

test('a message-level output_config is admitted on Anthropic’s wire only', () => {
  for (const r of [ANTHROPIC, RESPAN]) assert.deepEqual(onMessages(body(TURN), r), { eligible: true }, r.provider);
  for (const r of [row('fireworks', 'accounts/fireworks/models/kimi-k3'), row('openai', 'gpt-5.5'), row('venice', 'x')]) {
    const res = onMessages(body(TURN), r);
    assert.equal(res.reason, 'unsupported_message_field', r.provider);
    assert.equal(res.offendingField, 'output_config', r.provider);
  }
  // Only an object; any other message key keeps bailing, on any row.
  for (const bad of ['medium', null, ['effort'], 3]) {
    assert.equal(onMessages(body({ ...TURN, output_config: bad }), ANTHROPIC).offendingField, 'output_config', JSON.stringify(bad));
  }
  assert.equal(onMessages(body({ ...USER, name: 'x' }), ANTHROPIC).offendingField, 'name');
  // Not a chat-completions message field.
  const chat = evaluateDirectEligibility({ payload: { model: 'm', messages: [{ role: 'user', content: 'hi', output_config: { effort: 'low' } }] }, path: '/chat/completions', modelSuffixes: [], row: ANTHROPIC });
  assert.equal(chat.offendingField, 'output_config');
});

test('a tool_addition block is admitted on Anthropic’s wire only, in its shape', () => {
  for (const r of [ANTHROPIC, RESPAN]) assert.deepEqual(onMessages(body(TOOLS_TURN), r), { eligible: true }, r.provider);
  for (const r of [row('fireworks', 'accounts/fireworks/models/kimi-k3'), row('openai', 'gpt-5.5')]) {
    assert.equal(onMessages(body(TOOLS_TURN), r).reason, 'non_text_content', r.provider);
  }
  for (const bad of [{ type: 'tool_addition' }, { type: 'tool_addition', tool: 'get_weather' }, { type: 'tool_addition', tool: {} }, { type: 'tool_addition', tool: { type: '' } }, { ...ADDITION, cache_control: { type: 'forever' } }]) {
    assert.equal(onMessages(body({ role: 'system', content: [bad] }), ANTHROPIC).reason, 'non_text_content', JSON.stringify(bad));
  }
  // An unknown block type still bails on every row.
  assert.equal(onMessages(body({ role: 'user', content: [{ type: 'tool_removal', tool: { type: 'tool_reference', name: 'x' } }] }), ANTHROPIC).reason, 'non_text_content');
});

test('the projection sends both as they came', () => {
  const sent = projectAllowedFields(body(TURN, TOOLS_TURN), RESPAN, '/messages');
  assert.deepEqual(sent.messages[1], TURN);
  assert.deepEqual(sent.messages[2], TOOLS_TURN);
});

test('the detectors and the beta matcher', () => {
  assert.equal(hasMessageOutputConfig(body(TURN).messages), true);
  assert.equal(hasMessageOutputConfig(body(TOOLS_TURN).messages), false);
  assert.equal(hasToolAdditionBlock(body(TOOLS_TURN).messages), true);
  assert.equal(hasToolAdditionBlock(body(TURN).messages), false);
  for (const v of [undefined, null, 'x', [null, 3, 'm']]) {
    assert.equal(hasMessageOutputConfig(v), false);
    assert.equal(hasToolAdditionBlock(v), false);
  }
  assert.equal(namesBeta(PER_TURN, 'per-turn-control-'), true);
  assert.equal(namesBeta('x-per-turn-control-2026', 'per-turn-control-'), false);
  assert.equal(namesBeta(['per-turn-control-2026-07-01'], 'per-turn-control-'), false);
  assert.equal(namesBeta('inline-tools-2026-09-15', 'mid-conversation-tool-changes-', 'inline-tools-'), true);
});

test('without its beta the candidate is skipped under the old reason; with it the body goes as is', () => {
  assert.equal(missingBetaSkip(body(TURN), PER_TURN), undefined);
  assert.deepEqual(missingBetaSkip(body(TURN), TOOL_CHANGES), { skip: 'unsupported_message_field', offendingField: 'output_config' });
  assert.deepEqual(missingBetaSkip(body(TURN), undefined), { skip: 'unsupported_message_field', offendingField: 'output_config' });
  assert.equal(missingBetaSkip(body(TOOLS_TURN), TOOL_CHANGES), undefined);
  assert.equal(missingBetaSkip(body(TOOLS_TURN), 'inline-tools-2026-09-15'), undefined);
  assert.deepEqual(missingBetaSkip(body(TOOLS_TURN), PER_TURN), { skip: 'non_text_content' });
  assert.equal(missingBetaSkip(body(), undefined), undefined, 'a body with neither needs no beta');

  for (const r of [ANTHROPIC, RESPAN]) {
    const ok = MESSAGES_DIALECT.directProject(body(TURN, TOOLS_TURN), r, { headers: { 'anthropic-beta': BOTH } });
    assert.equal(ok.skip, undefined, r.provider);
    assert.deepEqual(ok.body.messages.slice(1), [TURN, TOOLS_TURN], r.provider);
    const partial = MESSAGES_DIALECT.directProject(body(TURN, TOOLS_TURN), r, { headers: { 'anthropic-beta': PER_TURN } });
    assert.equal(partial.skip, 'non_text_content', r.provider);
    const none = MESSAGES_DIALECT.directProject(body(TURN), r, { headers: {} });
    assert.equal(none.skip, 'unsupported_message_field', r.provider);
    assert.equal(none.offendingField, 'output_config', r.provider);
    assert.equal(MESSAGES_DIALECT.directProject(body(TURN), r).skip, 'unsupported_message_field', 'no headers at all');
  }
});
