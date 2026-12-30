// What an upstream's error body may contribute to a report or a trace:
// identifiers, never text. These tests are the containment property.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CALLER_KEYED_MEMBERS,
  ERROR_CATEGORIES,
  messageReason,
  reasonCategory,
  STATUS_ONLY_PROVIDERS,
  PARAM_VOCABULARY,
  reasonFields,
  reasonLabel,
  reasonParam,
  reasonReportFields,
  shouldReadErrorReason,
  upstreamErrorReason,
} from '../src/upstreamErrorReason.mjs';
import { buildErrorReport, ERROR_CODES } from '../src/errorReport.mjs';
import { sanitizeTrace } from '../src/trace.mjs';
import { TINFOIL_PROVIDER } from '../src/tinfoil.mjs';

const env = (error) => JSON.stringify({ error });
const SECRET = 'the launch codes are 0000';

test('an OpenAI-shaped envelope gives code, type and param, never the message', () => {
  const reason = upstreamErrorReason(env({
    message: `Unsupported parameter: 'max_tokens'. ${SECRET}`,
    type: 'invalid_request_error',
    param: 'max_tokens',
    code: 'unsupported_parameter',
  }));
  assert.deepEqual(reason, { code: 'unsupported_parameter', type: 'invalid_request_error', param: 'max_tokens', category: 'unrecognised' });
  assert.equal(JSON.stringify(reason).includes('launch'), false);
});

test('each member is optional and a null is not a value', () => {
  assert.deepEqual(upstreamErrorReason(env({ message: 'x', type: 'invalid_request_error', param: null, code: null })), { type: 'invalid_request_error', category: 'unrecognised' });
  // A message no wording matches is named as that, and nothing else of it.
  assert.deepEqual(upstreamErrorReason(env({ message: 'x' })), { category: 'unrecognised' });
  assert.deepEqual(upstreamErrorReason(env({ type: 'api_error' })), { type: 'api_error' });
});

test('OpenRouter: the provider envelope inside metadata.raw is read; the outer numeric code is not a code', () => {
  const body = JSON.stringify({
    error: {
      message: 'Provider returned error',
      code: 400,
      metadata: {
        provider_name: 'Azure',
        raw: env({ message: `Invalid 'reasoning.effort': ${SECRET}`, type: 'invalid_request_error', param: 'reasoning.effort', code: 'unsupported_value' }),
      },
    },
    user_id: 'org_x',
  });
  assert.deepEqual(upstreamErrorReason(body), { code: 'unsupported_value', type: 'invalid_request_error', param: 'reasoning.effort', category: 'unrecognised' });
  // raw as an object, and raw as prose (not JSON): nothing is taken from prose.
  assert.deepEqual(
    upstreamErrorReason(JSON.stringify({ error: { message: 'x', code: 400, metadata: { raw: { error: { code: 'context_length_exceeded', message: SECRET } } } } })),
    { code: 'context_length_exceeded', category: 'unrecognised' },
  );
  assert.deepEqual(upstreamErrorReason(JSON.stringify({ error: { message: 'x', code: 400, metadata: { raw: `no endpoints: ${SECRET}` } } })), { category: 'unrecognised' });
  // The provider's word wins member by member; the gateway's fills the rest.
  assert.deepEqual(
    upstreamErrorReason(JSON.stringify({ error: { message: 'x', code: 'gateway_code', type: 'gateway_type', metadata: { raw: env({ code: 'provider_code' }) } } })),
    { code: 'provider_code', type: 'gateway_type', category: 'unrecognised' },
  );
});

test('Anthropic, Google and bare envelopes', () => {
  assert.deepEqual(
    upstreamErrorReason(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `max_tokens: ${SECRET}` } })),
    // The request path in front of the message is a param; the rest is not read out.
    { type: 'invalid_request_error', param: 'max_tokens', category: 'unrecognised' },
  );
  assert.deepEqual(
    upstreamErrorReason(JSON.stringify([{ error: { code: 400, message: SECRET, status: 'INVALID_ARGUMENT' } }])),
    { code: 'INVALID_ARGUMENT', category: 'unrecognised' },
  );
  assert.deepEqual(upstreamErrorReason(JSON.stringify({ code: 'model_not_found', message: SECRET })), { code: 'model_not_found', category: 'unrecognised' });
  assert.deepEqual(upstreamErrorReason(JSON.stringify({ error: SECRET, code: 'bad_request' })), { code: 'bad_request' });
});

test('a value that is not identifier-shaped is dropped whole, never truncated', () => {
  for (const bad of [SECRET, 'two words', 'quote"d', 'a/b', '<b>x</b>', 'x'.repeat(65), 'x', '', 400, null, { a: 1 }, ['a'], '9lives', 'ünïcode']) {
    assert.equal(reasonLabel(bad), undefined, JSON.stringify(bad));
    assert.deepEqual(upstreamErrorReason(env({ code: bad, type: bad, message: 'm' })), { category: 'unrecognised' }, JSON.stringify(bad));
  }
  assert.equal(reasonLabel('unsupported_parameter'), 'unsupported_parameter');
  assert.equal(reasonLabel('INVALID_ARGUMENT'), 'INVALID_ARGUMENT');
  assert.equal(reasonLabel('invalid_request_error.sub-code'), 'invalid_request_error.sub-code');
});

test('param is rebuilt from the vocabulary: indexes dropped, cut at the first unknown name', () => {
  assert.equal(reasonParam('max_tokens'), 'max_tokens');
  assert.equal(reasonParam('messages[2].content'), 'messages.content');
  assert.equal(reasonParam('messages.[2].content[0].image_url.url'), 'messages.content.image_url.url');
  assert.equal(reasonParam('messages.0.role'), 'messages.role');
  assert.equal(reasonParam('reasoning.effort'), 'reasoning.effort');
  assert.equal(reasonParam('thinking.budget_tokens'), 'thinking.budget_tokens');
  assert.equal(reasonParam('text.format.schema'), 'text.format.schema');
  // Names the caller chose are request content: the path stops there.
  assert.equal(reasonParam('tools[0].function.parameters.properties.patient_ssn'), 'tools.function.parameters.properties._other');
  assert.equal(reasonParam('metadata.my_customer_name'), 'metadata._other');
  assert.equal(reasonParam('response_format.json_schema.schema.properties.diagnosis.type'), 'response_format.json_schema.schema.properties._other');
  assert.equal(reasonParam('launch_codes'), '_other');
  assert.equal(reasonParam(SECRET), '_other');
  assert.equal(reasonParam("messages['my secret'].content"), 'messages.content');
  // Bounded: depth, input length, type.
  assert.equal(reasonParam('items.items.items.items.items.items.items.items'), 'items.items.items.items.items.items');
  assert.equal(reasonParam(`messages.${'content.'.repeat(60)}role`), undefined);
  for (const bad of ['', '[0]', '...', null, undefined, 7, { a: 1 }]) assert.equal(reasonParam(bad), undefined);
  // Idempotent, so a boundary can apply it to a value already reduced.
  for (const p of ['messages[2].content', 'tools[0].function.parameters.properties.x', 'nope']) {
    assert.equal(reasonParam(reasonParam(p)), reasonParam(p));
  }
});

test('every character of a param comes from the vocabulary', () => {
  const allowed = new Set([...PARAM_VOCABULARY, '_other']);
  const inputs = [
    'messages[0].content[1].text', 'tools[3].function.name', `a.${SECRET}`, 'input[0].content[0].image_url',
    'metadata.user secret key', 'tool_choice.function.name.extra.deep.path', 'ünïcode.content', 'messages.<script>',
  ];
  for (const input of inputs) {
    const out = reasonParam(input);
    if (out === undefined) continue;
    for (const segment of out.split('.')) assert.ok(allowed.has(segment), `${input} -> ${out}`);
  }
  // The vocabulary itself is plain field names.
  for (const name of PARAM_VOCABULARY) assert.match(name, /^[A-Za-z][A-Za-z0-9_]{0,31}$/);
});

test('bodies that are not an error envelope give nothing, and nothing throws', () => {
  for (const text of [undefined, null, '', 'upstream connect error', '<html>502</html>', '[]', 'null', '7', '"str"', '{"error":null}', '{', 'x'.repeat(70_000)]) {
    assert.deepEqual(upstreamErrorReason(text), {}, String(text).slice(0, 20));
  }
  // Too large to be an envelope: not parsed even though it is valid JSON.
  assert.deepEqual(upstreamErrorReason(JSON.stringify({ error: { code: 'real_code', message: 'm'.repeat(70_000) } })), {});
});

test('which statuses are read, and from whom', () => {
  for (const s of [400, 402, 403, 404, 413, 422, 500, 502, 503, 529]) assert.equal(shouldReadErrorReason(s, 'azure'), true, String(s));
  for (const s of [200, 399, 401, 429, 600, undefined, '400']) assert.equal(shouldReadErrorReason(s, 'azure'), false, String(s));
  // Tinfoil (the private models) stays status-only, whatever the status.
  assert.deepEqual([...STATUS_ONLY_PROVIDERS], ['tinfoil']);
  assert.equal(TINFOIL_PROVIDER, 'tinfoil', 'the status-only list names the provider as the candidate loop does');
  for (const s of [400, 403, 404, 422]) assert.equal(shouldReadErrorReason(s, TINFOIL_PROVIDER), false, String(s));
  // No provider named: nothing is read.
  for (const p of [undefined, null, '', 7]) assert.equal(shouldReadErrorReason(400, p), false, String(p));
  for (const p of ['openrouter', 'venice', 'fireworks', 'openai', 'anthropic']) assert.equal(shouldReadErrorReason(400, p), true, p);
});

test('param stops at a member whose members the caller names, even when the next name is a field name', () => {
  assert.equal(reasonParam('tools[0].function.parameters.properties.reasoning'), 'tools.function.parameters.properties._other');
  assert.equal(reasonParam('tools[0].function.parameters.properties.model.type'), 'tools.function.parameters.properties._other');
  assert.equal(reasonParam('response_format.json_schema.schema.properties.name'), 'response_format.json_schema.schema.properties._other');
  assert.equal(reasonParam('text.format.schema.items.properties.content'), 'text.format.schema.items.properties._other');
  assert.equal(reasonParam('metadata.user'), 'metadata._other');
  assert.equal(reasonParam('client_metadata.model'), 'client_metadata._other');
  assert.equal(reasonParam('logit_bias.50256'), 'logit_bias');
  assert.equal(reasonParam('logit_bias.name'), 'logit_bias._other');
  assert.equal(reasonParam('messages[1].tool_calls[0].function.arguments.content'), 'messages.tool_calls.function.arguments._other');
  assert.equal(reasonParam('messages[1].content[0].input.name'), 'messages.content.input._other');
  // The member itself is still named, and `input` at the top is the API's own.
  assert.equal(reasonParam('tools[0].function.parameters.properties'), 'tools.function.parameters.properties');
  assert.equal(reasonParam('metadata'), 'metadata');
  assert.equal(reasonParam('input[1].content[0].type'), 'input.content.type');
  for (const member of CALLER_KEYED_MEMBERS) assert.ok(PARAM_VOCABULARY.has(member), member);
  // Idempotent across the cut.
  for (const p of ['tools[0].function.parameters.properties.reasoning', 'metadata.user', 'messages.content.input.name', 'logit_bias.1']) {
    assert.equal(reasonParam(reasonParam(p)), reasonParam(p), p);
  }
});

test('the report boundary: upstream_type is identifier-shaped, upstream_param is rebuilt again', () => {
  const report = buildErrorReport(ERROR_CODES.UPSTREAM_ERROR_STATUS, {
    upstream_status: 400,
    ...reasonReportFields({ code: 'unsupported_parameter', type: 'invalid_request_error', param: 'messages[0].content' }),
  });
  assert.equal(report.upstream_code, 'unsupported_parameter');
  assert.equal(report.upstream_type, 'invalid_request_error');
  assert.equal(report.upstream_param, 'messages.content');
  // Handed raw values by a careless call site, the boundary still holds.
  const careless = buildErrorReport(ERROR_CODES.UPSTREAM_ERROR_STATUS, {
    upstream_status: 400,
    upstream_code: SECRET,
    upstream_type: SECRET,
    upstream_param: `tools[0].function.parameters.properties.${SECRET}`,
  });
  assert.equal('upstream_code' in careless, false);
  assert.equal('upstream_type' in careless, false);
  assert.equal(careless.upstream_param, 'tools.function.parameters.properties._other');
  assert.equal(JSON.stringify(careless).includes('launch'), false);
  // Absent stays absent.
  assert.deepEqual(reasonReportFields(undefined), {});
  assert.deepEqual(reasonReportFields({}), {});
});

test('the trace boundary: a failed candidate carries the reduced reason and nothing else', () => {
  const trace = sanitizeTrace({
    route: {
      chosen: 'openrouter',
      failed: [
        { provider: 'azure', status: 400, code: 'unsupported_value', type: 'invalid_request_error', param: 'reasoning.effort', message: SECRET, kind: 'x' },
        { provider: 'venice', status: 400, code: SECRET, type: 'two words', param: `metadata.${SECRET}` },
        { provider: 'fireworks', status: 503 },
      ],
    },
  });
  assert.deepEqual(trace.route.failed, [
    { provider: 'azure', status: 400, class: 'http_4xx', code: 'unsupported_value', type: 'invalid_request_error', param: 'reasoning.effort' },
    { provider: 'venice', status: 400, class: 'http_4xx', param: 'metadata._other' },
    { provider: 'fireworks', status: 503, class: 'http_5xx' },
  ]);
  assert.equal(JSON.stringify(trace).includes('launch'), false);
  assert.deepEqual(reasonFields({ code: 'a', type: 'ok_type', param: 'model' }), { type: 'ok_type', param: 'model' });
});

// A Tinfoil answer cannot be driven from a test without its attestation, so
// the rule that keeps it status-only is pinned at the source: every place the
// server decides to read a reason names the provider it is deciding for, and
// a reason is only ever extracted beside such a decision.
test('every reason read in the server is decided per provider', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const decisions = [...src.matchAll(/shouldReadErrorReason\(([^()]*)\)/g)].map((m) => m[1].split(',').map((a) => a.trim()));
  assert.equal(decisions.length, 5, 'two candidate loops, two passed-through reports (one decided twice)');
  for (const args of decisions) {
    assert.equal(args.length, 2, `status and provider: ${args.join(', ')}`);
    assert.match(args[1], /^(cand\.provider|chosenProvider|servingProvider)$/);
  }
  const extractions = [...src.matchAll(/upstreamErrorReason\(/g)].length;
  assert.equal(extractions, 4, 'a new extraction site must be decided per provider too, and counted here');
});

// --- message categories -----------------------------------------------------

const anthropic = (message) => JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } });

// Wordings as Vertex AI's Anthropic endpoint returned them on 2026-12-30.
const OBSERVED = [
  ['messages.1.content.0: Invalid `signature` in `thinking` block', 'thinking_signature', 'messages.content'],
  ['messages.1.content.0: Invalid `data` in `redacted_thinking` block', 'thinking_data', 'messages.content'],
  [
    'messages.2.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_01A. Each `tool_result` block must have a corresponding `tool_use` block in the previous message.',
    'tool_result_orphan',
    'messages.content',
  ],
  [
    'messages.2: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01A. Each `tool_use` block must have a corresponding `tool_result` block in the next message.',
    'tool_use_unanswered',
    'messages',
  ],
  ['messages: text content blocks must be non-empty', 'empty_text', 'messages'],
  ['A maximum of 4 blocks with cache_control may be provided. Found 5.', 'cache_control_limit', undefined],
  ['messages.0.content.0.text.bogus: Extra inputs are not permitted', 'extra_field', 'messages.content.text._other'],
  ['This model does not support assistant message prefill. The conversation must end with a user message.', 'prefill', undefined],
  ['Could not process image', 'image', undefined],
  ["tools.0.custom.input_schema.type: Input should be 'object'", 'tool_schema', 'tools._other'],
  [
    'Unexpected value(s) `not-a-beta-2020-01-01` for the `anthropic-beta` header. Please consult our documentation at platform.claude.com/docs or try again without the header.',
    'beta_header',
    undefined,
  ],
  ['`temperature` is deprecated for this model.', 'deprecated_param', undefined],
  [
    '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.',
    'thinking_config',
    undefined,
  ],
  ['tool_choice: type "tool" and "any" are not supported for this model.', 'tool_choice', 'tool_choice'],
  ['tools: Tool names must be unique.', 'tool_names', 'tools'],
  [
    'max_tokens: 999999999 > 128000, which is the maximum allowed number of output tokens for claude-opus-5-6',
    'max_tokens',
    'max_tokens',
  ],
  ['prompt is too long: 1100138 tokens > 1000000 maximum', 'prompt_too_long', undefined],
  [
    'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block.',
    'thinking_binding',
    'messages.content',
  ],
];

// Fireworks chat completions and Vertex AI's OpenAI-compatible Gemini endpoint, 2026-12-30.
const OBSERVED_OTHER = [
  ['Kimi K3 tool messages need a resolvable tool name: carry `tool`/`name`, or match a preceding assistant tool_call by order.', 'tool_result_orphan'],
  ['Error validating JSON Schema: <ValidationError: "\'nope\' is not valid under any of the given schemas">', 'tool_schema'],
  ['Validation: tool named "zzz" in tool_choice is not present in tools', 'tool_choice'],
  ["Validation: The 'messages' field cannot be empty. At least one message is required.", 'empty_input'],
  ["Unknown message role 'wizard' at index 0.", 'role'],
  ['Validation: Max tokens must not exceed 1048576, got 99999999', 'max_tokens'],
  ['Validation: Temperature must be between 0 and 2, got 9', 'sampling_range'],
  ['Invalid image or video input', 'media'],
  ["Invalid json_schema format: Invalid JSON Schema: 'nope' is not valid under any of the given schemas", 'response_format_schema'],
  ["This model's maximum context length is 1048576 tokens. However, your messages resulted in 1500040 tokens. Please reduce the length of the messages.", 'prompt_too_long'],
  ['Model not found, inaccessible, and/or not deployed', 'model_not_found'],
  ['Validation: Maximum of 32 stop sequences allowed, got 40', 'stop_sequences'],
  ['Failed to deserialize the JSON body into the target type: data did not match any variant of untagged enum ReasoningEffort at line 1 column 132', 'body_parse'],
  ['Validation: something this list has no wording for', 'validation'],
  ['Expected a valid JSON object in the request', 'body_parse'],
  ["unrecognized type 'nope' at top-level", 'tool_schema'],
  ['`allowed_function_names` should be a subset of the provided `function_declarations` names. Found invalid function names: zzz', 'tool_choice'],
  ['Unable to submit request because Model input cannot be empty. Learn more: https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/gemini', 'empty_input'],
  ["Unrecognized 'role' field for a message; found: 'wizard'.", 'role'],
  ['Unable to submit request because it has a maxOutputTokens value of 99999999 but the supported range is from 1 (inclusive) to 65537 (exclusive). Update the value and try again.', 'max_tokens'],
  ['Unable to submit request because it has a temperature value of 9 but the supported range is from 0 (inclusive) to 2.0001 (exclusive). Update the value and try again.', 'sampling_range'],
  ['The provided file uses a format or codec that is not supported.', 'media'],
  ["Invalid response_json_schema: unrecognized type 'nope' at top-level", 'response_format_schema'],
  ['The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1500024.', 'prompt_too_long'],
  ["Malformed publisher model (`model`: 'nonexistent-model-xyz') for the 'openapi' request endpoint ID; expected '<publisher>/<model>'.", 'model_not_found'],
  ['* GenerateContentRequest.generation_config.stop_sequences: the number of stop_sequences must not exceed 5.\n', 'stop_sequences'],
  ["Expected 'reasoning_effort' to be one of: 'high', 'low', 'max', 'medium', 'minimal', 'none', 'xhigh'; found 'ultra'.", 'reasoning_effort'],
  ['Unable to submit request because of something this list has no wording for.', 'validation'],
  ['Overloaded', 'overloaded'],
];

test("Fireworks' and Gemini's wordings are recognised under the same category names", () => {
  for (const [message, category] of OBSERVED_OTHER) {
    const fireworks = upstreamErrorReason(env({ code: 400, type: 'invalid_request_error', message }));
    assert.equal(fireworks.category, category, message);
    const google = upstreamErrorReason(JSON.stringify([{ error: { code: 400, status: 'INVALID_ARGUMENT', message } }]));
    assert.equal(google.category, category, message);
    assert.ok(ERROR_CATEGORIES.includes(category), category);
    for (const value of Object.values(google)) assert.match(value, /^[A-Za-z][A-Za-z0-9_.\-]{1,63}$/);
  }
});

test('an Anthropic message is recognised as a category, and the path in front of it as a param', () => {
  for (const [message, category, param] of OBSERVED) {
    const reason = upstreamErrorReason(anthropic(message));
    assert.equal(reason.category, category, message);
    assert.equal(reason.param, param, message);
    assert.equal(reason.type, 'invalid_request_error');
  }
});

test('every category a pattern can produce is in the closed set, and nothing else passes the boundary', () => {
  for (const [, category] of OBSERVED) assert.ok(ERROR_CATEGORIES.includes(category), category);
  for (const category of ERROR_CATEGORIES) assert.equal(reasonCategory(category), category);
  for (const bad of ['', 'other', 'thinking_signature ', SECRET, 42, null, undefined, ['billing']]) {
    assert.equal(reasonCategory(bad), undefined);
  }
});

test('no character of the message leaves: the result is a category name and a rebuilt param', () => {
  for (const [message] of OBSERVED) {
    const reason = upstreamErrorReason(anthropic(`${message} ${SECRET}`));
    const out = JSON.stringify(reason);
    assert.equal(out.includes(SECRET), false);
    assert.equal(out.includes('toolu_01A'), false);
    assert.equal(out.includes('not-a-beta'), false);
    assert.equal(out.includes('bogus'), false);
    for (const value of Object.values(reason)) assert.match(value, /^[A-Za-z][A-Za-z0-9_.\-]{1,63}$/);
  }
});

test('text the message quotes cannot choose the category: patterns match only at the start', () => {
  // A wording quoted after the opening, as a caller-chosen name would be.
  const quoted = 'Unexpected value(s) `prompt is too long` for the `anthropic-beta` header.';
  assert.equal(messageReason(quoted).category, 'beta_header');
  assert.deepEqual(messageReason(`Something else entirely. prompt is too long ${SECRET}`), { category: 'unrecognised' });
  assert.deepEqual(messageReason(`Invalid value: '${SECRET}' Your credit balance is too low`), { category: 'unrecognised' });
});

test('a message no wording matches is named unrecognised; one that is not a string gives nothing', () => {
  assert.deepEqual(messageReason('The model is having a bad day.'), { category: 'unrecognised' });
  assert.deepEqual(messageReason(undefined), {});
  assert.deepEqual(messageReason(''), {});
  assert.deepEqual(messageReason({ message: 'prompt is too long' }), {});
  // Oversized: not tested against the wordings at all.
  assert.deepEqual(messageReason(`prompt is too long ${'x'.repeat(5000)}`), { category: 'unrecognised' });
  // A word and a colon is a path only when the word is a request field.
  assert.deepEqual(messageReason('Validation: Max tokens must not exceed 1048576, got 99999999'), { category: 'max_tokens' });
  // A path that is not a request path is not a param.
  assert.equal(messageReason(`${SECRET}: prompt is too long`).param, undefined);
});

test("the envelope's own param wins over the path in front of the message", () => {
  const reason = upstreamErrorReason(env({ type: 'invalid_request_error', param: 'max_tokens', message: 'messages.0: prompt is too long' }));
  assert.equal(reason.param, 'max_tokens');
  assert.equal(reason.category, 'prompt_too_long');
});

test("OpenRouter's wrapped provider envelope is recognised the same way", () => {
  const inner = anthropic('messages.3.content.1: Invalid `signature` in `thinking` block');
  const reason = upstreamErrorReason(env({ code: 400, message: 'Provider returned error', metadata: { raw: inner } }));
  assert.equal(reason.category, 'thinking_signature');
  assert.equal(reason.param, 'messages.content');
});

test('the category rides a failed candidate in the trace and the error report, re-checked at each boundary', () => {
  const failed = reasonFields(upstreamErrorReason(anthropic('prompt is too long: 1100138 tokens > 1000000 maximum')));
  assert.deepEqual(failed, { type: 'invalid_request_error', category: 'prompt_too_long' });
  assert.deepEqual(reasonFields({ category: SECRET }), {});
  assert.deepEqual(reasonReportFields(failed), { upstream_type: 'invalid_request_error', upstream_category: 'prompt_too_long' });

  const trace = sanitizeTrace({
    route: { chosen: 'openrouter', failed: [{ provider: 'anthropic', status: 400, ...failed }, { provider: 'respan', status: 400, category: SECRET }] },
  });
  assert.equal(trace.route.failed[0].category, 'prompt_too_long');
  assert.equal('category' in trace.route.failed[1], false);

  const report = buildErrorReport(ERROR_CODES.UPSTREAM_ERROR_STATUS, { upstream_status: 400, upstream_category: 'thinking_binding' });
  assert.equal(report.upstream_category, 'thinking_binding');
  const bad = buildErrorReport(ERROR_CODES.UPSTREAM_ERROR_STATUS, { upstream_status: 400, upstream_category: SECRET });
  assert.equal('upstream_category' in bad, false);
});
