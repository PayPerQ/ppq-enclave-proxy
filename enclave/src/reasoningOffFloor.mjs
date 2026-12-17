// "Reasoning off" on an upstream that cannot turn reasoning off.
//
// A chat body can ask for no reasoning three ways: the legacy top-level
// `reasoning_effort: "none"`, OpenRouter's `reasoning: { effort: "none" }`,
// and `reasoning: { enabled: false }`. An upstream whose model always reasons
// refuses all three: OpenRouter answers 400 "Reasoning is mandatory for this
// endpoint and cannot be disabled", Azure OpenAI 400 `unsupported_value` on
// `reasoning.effort`, Fireworks 400 "GLM-5.3 is a thinking-only model". The
// caller's intent is plain (think as little as you can), and a refusal serves
// nobody: production showed one account retrying `openai/gpt-5-nano` with
// `reasoning_effort: "none"` hundreds of times a day for two weeks.
//
// horse-power names, per candidate, the lowest effort that upstream was
// PROBED to accept (`reasoning_off_as`, horse-power
// directProviders/reasoningOffFloor.ts). For that candidate only, an "off"
// request is rewritten to that effort before the body is built. A candidate
// without the field is untouched: a direct row keeps bailing or failing over
// as before, and an upstream that honours a true off (`reasoning_off`) still
// gets one. hp sends at most one of the two fields on a candidate.
//
// The value is an ENUM from hp, never content, and only the two efforts below
// are accepted: anything else is ignored rather than put on a wire body.

/**
 * Response header naming the effort an "off" request was sent at, on the
 * candidate that answered. Absent when the request was served as asked.
 */
export const REASONING_EFFORT_HEADER = 'Ppq-Reasoning-Effort';

/** The efforts hp may name as a floor. */
export const REASONING_OFF_FLOORS = Object.freeze(['minimal', 'low']);

/** The floor a candidate carries, or undefined. */
export function reasoningOffFloorOf(candidate) {
  const floor = candidate?.reasoning_off_as;
  return typeof floor === 'string' && REASONING_OFF_FLOORS.includes(floor) ? floor : undefined;
}

// Members of OpenRouter's `reasoning` object that configure reasoning; the
// same three dropShadowedReasoningEffort and the direct canonicalizer read.
const CONFIG_MEMBERS = ['effort', 'max_tokens', 'enabled'];

function configuringObject(reasoning) {
  if (reasoning === null || typeof reasoning !== 'object' || Array.isArray(reasoning)) return null;
  return CONFIG_MEMBERS.some((k) => reasoning[k] != null) ? reasoning : null;
}

/**
 * Which directive, if any, asks for reasoning off: 'object', 'legacy' or
 * null. Precedence is the one every path already uses: a `reasoning` object
 * that configures something outranks the legacy field.
 *
 * An object is an "off" only when it says nothing else: `effort: "none"`
 * (without `enabled: true` or a budget), or a bare `enabled: false`. A
 * contradictory object (`enabled: false` beside `effort: "high"`, or beside a
 * budget) is left for the upstream to judge, as today.
 */
export function reasoningOffDirective(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const obj = configuringObject(payload.reasoning);
  if (obj) {
    if (obj.max_tokens != null) return null;
    if (obj.effort === 'none') return obj.enabled === true ? null : 'object';
    if (obj.enabled === false && obj.effort == null) return 'object';
    return null;
  }
  return payload.reasoning_effort === 'none' ? 'legacy' : null;
}

/**
 * The payload a candidate with `floor` should be built from: the same object
 * when there is no floor or the request does not ask for reasoning off, else
 * a shallow copy whose "off" directive names `floor` instead. Never mutates
 * its input, so each candidate reads the caller's own body.
 *
 *   - legacy field: `reasoning_effort` becomes the floor;
 *   - object: `effort` becomes the floor and `enabled` is removed (an
 *     `enabled: false` beside an effort is a contradiction upstreams refuse);
 *     other members (`exclude`) ride unchanged. A legacy field the object was
 *     shadowing goes with it, so the body states one directive.
 */
export function withReasoningOffFloor(payload, floor) {
  if (!REASONING_OFF_FLOORS.includes(floor)) return payload;
  const directive = reasoningOffDirective(payload);
  if (directive === null) return payload;
  if (directive === 'legacy') return { ...payload, reasoning_effort: floor };
  const { enabled: _enabled, ...rest } = payload.reasoning;
  const { reasoning_effort: _shadowed, ...body } = payload;
  return { ...body, reasoning: { ...rest, effort: floor } };
}
