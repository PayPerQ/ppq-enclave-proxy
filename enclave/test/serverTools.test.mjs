import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUnsupportedServerTool, requestsCompaction, stripUnsupportedServerTools } from '../src/serverTools.mjs';

const ADVISOR = { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-4-8' };
const OR_ADVISOR = { type: 'openrouter:advisor', parameters: { model: 'anthropic/claude-opus-4.8' } };
const FN = { type: 'function', function: { name: 'read', parameters: {} } };
const CUSTOM = { name: 'read', input_schema: { type: 'object' } };

test('only the listed OpenRouter tools, and no advisor tool, are kept', () => {
  for (const type of ['advisor_20260301', 'openrouter:advisor', 'OpenRouter:Advisor', 'openrouter:subagent', 'openrouter:fusion', 'openrouter:shell', 'openrouter:files', 'openrouter:image_generation', 'openrouter:not_yet_released']) {
    assert.equal(isUnsupportedServerTool({ type }), true, type);
  }
  for (const t of [FN, CUSTOM, { type: 'custom', name: 'advisor' }, { type: 'advisory', name: 'x' }, { type: 'web_search_20250305', name: 'web_search' }, { type: 'openrouter:web_search' }, { type: 'openrouter:web_fetch' }, { type: 'openrouter:datetime' }, { type: 'bash_20250124', name: 'bash' }, null, 'x', {}]) {
    assert.equal(isUnsupportedServerTool(t), false, JSON.stringify(t));
  }
});

test('a body without such a tool is left as it is', () => {
  const body = { tools: [FN, CUSTOM], tool_choice: 'auto', messages: [{ role: 'user', content: 'hi' }] };
  const before = structuredClone(body);
  assert.equal(stripUnsupportedServerTools(body), 0);
  assert.deepEqual(body, before);
  for (const b of [undefined, null, [], {}, { tools: 'x' }, { messages: [null] }]) assert.equal(stripUnsupportedServerTools(b), 0);
});

test('the other tools stay, and a tool_choice for a removed tool goes', () => {
  const body = { tools: [CUSTOM, ADVISOR], tool_choice: { type: 'tool', name: 'advisor' } };
  assert.equal(stripUnsupportedServerTools(body), 1);
  assert.deepEqual(body, { tools: [CUSTOM] });
  const kept = { tools: [CUSTOM, ADVISOR], tool_choice: { type: 'tool', name: 'read' } };
  stripUnsupportedServerTools(kept);
  assert.deepEqual(kept.tool_choice, { type: 'tool', name: 'read' });
  const only = { tools: [OR_ADVISOR], tool_choice: 'required' };
  stripUnsupportedServerTools(only);
  assert.deepEqual(only, {});
  const allowed = { tools: [FN, OR_ADVISOR], tool_choice: { type: 'allowed_tools', tools: [{ type: 'openrouter:advisor' }, { type: 'function', name: 'read' }] } };
  stripUnsupportedServerTools(allowed);
  assert.deepEqual(allowed.tool_choice.tools, [{ type: 'function', name: 'read' }]);
});

test('a tool added mid-conversation is removed too', () => {
  const add = (tool) => ({ type: 'tool_addition', tool });
  const body = { messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: [add(ADVISOR)] }, { role: 'user', content: [add(ADVISOR), add(CUSTOM), { type: 'text', text: 'go' }] }] };
  assert.equal(stripUnsupportedServerTools(body), 2);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }, { role: 'user', content: [add(CUSTOM), { type: 'text', text: 'go' }] }]);
});

test('a wrapped definition is read, and a choice for a tool added later stays', () => {
  const wrap = (definition) => ({ type: 'tool_addition', tool: { type: 'tool_definition', definition } });
  const body = { tools: [ADVISOR], tool_choice: { type: 'tool', name: 'read' }, messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: [wrap(ADVISOR), wrap(CUSTOM)] }] };
  assert.equal(stripUnsupportedServerTools(body), 2);
  assert.deepEqual(body, { tool_choice: { type: 'tool', name: 'read' }, messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: [wrap(CUSTOM)] }] });
});

test('tools inside a Responses namespace or input item are checked too', () => {
  const read = { type: 'function', name: 'read' };
  const body = {
    tools: [{ type: 'namespace', name: 'n', tools: [read, OR_ADVISOR] }, { type: 'namespace', name: 'm', tools: [OR_ADVISOR] }],
    input: [{ type: 'message', role: 'user', content: 'hi' }, { type: 'additional_tools', tools: [read, OR_ADVISOR] }],
  };
  assert.equal(stripUnsupportedServerTools(body), 3);
  assert.deepEqual(body.tools, [{ type: 'namespace', name: 'n', tools: [read] }]);
  assert.deepEqual(body.input[1].tools, [read]);
  const schema = { tools: [{ type: 'function', name: 'f', parameters: { type: 'object', properties: { t: { type: 'openrouter:advisor' } } } }] };
  assert.equal(stripUnsupportedServerTools(schema), 0);
});

test('a tool_choice for an unsupported tool that was never declared goes too', () => {
  const body = { tools: [FN], tool_choice: { type: 'openrouter:advisor' } };
  stripUnsupportedServerTools(body);
  assert.deepEqual(body, { tools: [FN] });
});

test('compaction is told apart from the other context edits', () => {
  assert.equal(requestsCompaction({ context_management: { edits: [{ type: 'clear_thinking_20251015' }, { type: 'compact_20260112' }] } }), true);
  for (const b of [undefined, {}, { context_management: null }, { context_management: { edits: [{ type: 'clear_tool_uses_20250919' }, null] } }]) assert.equal(requestsCompaction(b), false);
});
