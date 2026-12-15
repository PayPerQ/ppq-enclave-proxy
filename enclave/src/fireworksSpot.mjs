/**
 * Fireworks Spot (horse-power `fireworks-spot` provider): the same models on
 * the same host and key at half the Standard price, served best effort. When
 * Spot has no capacity Fireworks answers 429 or 503 and does not fall back
 * itself; the Standard `fireworks` candidate hp lists right behind this one
 * serves the request, with the same `x-session-affinity`, so the prompt cache
 * carries over (probed 2026-12-15: cached tokens survive the switch in both
 * directions).
 *
 * Spot is addressed by its router id, `accounts/fireworks/routers/<model>-spot`,
 * never by `service_tier: "spot"` on the Standard id. The answer does not say
 * which tier served it, so the id is the only thing that makes the request a
 * Spot one: a dropped body field would be served and billed at Standard while
 * hp priced it as Spot, and a router id cannot degrade that way.
 */

export const FIREWORKS_SPOT_PROVIDER = 'fireworks-spot';

/** The one id shape a Spot candidate may name (upstreamBinding.mjs). */
export const FIREWORKS_SPOT_ROUTER_RE = /^accounts\/fireworks\/routers\/([a-z0-9][a-z0-9-]{0,80})-spot$/;

/**
 * The Standard model id a Spot router answers under, or undefined for any
 * other id. Fireworks echoes `accounts/fireworks/models/<model>` in `model` on
 * a Spot answer (the router id only on a non-streaming Messages answer;
 * probed 2026-12-15), so the response rewriter has to know both to keep the
 * wire id from the client.
 */
export function fireworksSpotBaseModel(upstreamModel) {
  if (typeof upstreamModel !== 'string') return undefined;
  const m = FIREWORKS_SPOT_ROUTER_RE.exec(upstreamModel);
  return m ? `accounts/fireworks/models/${m[1]}` : undefined;
}

/**
 * Wire ids, besides the candidate's own `upstream_model`, that its answer may
 * carry in `model`. Only a Spot candidate has one.
 */
export function echoedModelIds(provider, upstreamModel) {
  if (provider !== FIREWORKS_SPOT_PROVIDER) return [];
  const base = fireworksSpotBaseModel(upstreamModel);
  return base ? [base] : [];
}

// Bounds on what hp may ask for. Below the floor a healthy answer would be
// cut off; above the ceiling the deadline no longer protects anyone.
export const FIRST_TOKEN_DEADLINE_FLOOR_MS = 1_000;
export const FIRST_TOKEN_DEADLINE_CEIL_MS = 180_000;
const CHARS_PER_TOKEN = 4;

function nonNegative(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * How long to wait for a candidate's status line before giving up on it and
 * trying the next one, in ms, or undefined for no deadline (every candidate
 * that carries no `first_token_deadline`, which is every one but Spot).
 *
 * Fireworks holds the status line until the first token is generated (probed
 * 2026-12-15: headers and first token arrive together, Standard and Spot), so
 * a deadline on the status line is a deadline on the first token, and a Spot
 * request waiting in Fireworks' queue is bounded by it. Fireworks bills the
 * prompt of a request cancelled this way, so the budget grows with the prompt
 * (prefill takes longer) and, for a non-streaming request, with the output it
 * may generate before the status line arrives.
 *
 * The policy is hp's, so it can be tuned without a new image:
 *   { base_ms, per_1k_input_tokens_ms?, per_output_token_ms?,
 *     assumed_output_tokens?, max_ms? }
 * A policy without a usable `base_ms` yields no deadline. The result is
 * clamped to [FIRST_TOKEN_DEADLINE_FLOOR_MS, FIRST_TOKEN_DEADLINE_CEIL_MS].
 *
 * @param {object} candidate the /authorize candidate
 * @param {object} body the request body as it is sent upstream (`stream` and
 *   the output cap are read from it; chat and Messages name them alike)
 * @param {number} bodyBytes its serialized size
 */
export function firstTokenDeadlineMs(candidate, body, bodyBytes) {
  const stream = body?.stream === true;
  const maxTokens = Math.max(
    0,
    ...[body?.max_tokens, body?.max_completion_tokens].filter((v) => typeof v === 'number' && Number.isFinite(v)),
  );
  const policy = candidate?.first_token_deadline;
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) return undefined;
  const base = nonNegative(policy.base_ms);
  if (base === undefined || base === 0) return undefined;
  const per1k = nonNegative(policy.per_1k_input_tokens_ms) ?? 0;
  const perOutput = nonNegative(policy.per_output_token_ms) ?? 0;
  const assumedOutput = nonNegative(policy.assumed_output_tokens) ?? 0;
  const inputTokens = (nonNegative(bodyBytes) ?? 0) / CHARS_PER_TOKEN;
  let budget = base + (inputTokens / 1000) * per1k;
  if (stream !== true) {
    // Non-streaming: the status line arrives with the whole answer.
    const declared = nonNegative(maxTokens);
    budget += (declared !== undefined && declared > 0 ? declared : assumedOutput) * perOutput;
  }
  const ceil = Math.min(nonNegative(policy.max_ms) ?? FIRST_TOKEN_DEADLINE_CEIL_MS, FIRST_TOKEN_DEADLINE_CEIL_MS);
  const bounded = Math.min(Math.round(budget), Math.max(ceil, FIRST_TOKEN_DEADLINE_FLOOR_MS));
  return Math.max(bounded, FIRST_TOKEN_DEADLINE_FLOOR_MS);
}

/** The failure class a candidate dropped at its deadline is traced under. */
export const FIRST_TOKEN_DEADLINE_CLASS = 'deadline';
