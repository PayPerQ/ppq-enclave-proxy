/**
 * Lab moderation policy: what horse-power may ask this enclave to screen, and
 * for which models (horse-power ADR 0005).
 *
 * THE SPLIT
 * ---------
 * horse-power decides WHO is screened and how strictly, and says so at
 * /enclave/authorize as `moderation`: a list of policies, one per model lab
 * (the vendor that trains a model and enforces its usage policy, whichever
 * provider serves it). This module is the enclave's boundary for that list.
 * It decides two things hp cannot:
 *
 *  - WHICH MODERATORS EXIST. A policy naming a moderator this build does not
 *    implement is dropped.
 *  - WHO MAY RECEIVE A PROMPT. `MODERATOR_LABS` names, per moderator, the labs
 *    whose requests it may be sent. hp is outside the attestation, so without
 *    this it could direct any prompt to any moderator's operator. A policy
 *    pairing a moderator with a lab not listed here is dropped. Widening the
 *    list changes who receives a prompt, so it is a measured change, on
 *    purpose.
 *
 * A policy is applied to a request only when the model about to be sent
 * belongs to the policy's lab (`policyForPayload`): the enclave matches the
 * lab itself rather than trusting that hp sent the right policy.
 *
 * Pure: no I/O, no node:* imports.
 */

/**
 * moderator -> the labs whose requests it may receive.
 *
 * `openai-moderation` is OpenAI's moderation endpoint (api.openai.com). It may
 * receive requests bound for:
 *
 *  - `openai`: OpenAI's own models. OpenAI is already a recipient of those
 *    prompts, on whichever provider serves them.
 *  - `google`: Google's Gemini models. This one DOES add a recipient: the
 *    intent-bearing parts of a request bound for Google are also sent to
 *    OpenAI. Google publishes no moderation endpoint with a comparable
 *    category set, and its own filter tells a reseller nothing until after
 *    the request was served. Disclosed in the README and the privacy policy.
 */
export const MODERATOR_LABS = Object.freeze({
  'openai-moderation': Object.freeze(['openai', 'google']),
});

export const MODERATION_MODES = Object.freeze(['observe', 'enforce']);
export const MAX_CHARS_BOUNDS = Object.freeze({ min: 500, max: 32_000 });
export const TIMEOUT_MS_BOUNDS = Object.freeze({ min: 200, max: 10_000 });
/** A moderation category as a moderator names it: `illicit`, `illicit/violent`, `self-harm/intent`. */
export const CATEGORY_RE = /^[a-z][a-z0-9_/-]{0,39}$/;
export const MAX_CATEGORIES = 24;
/** No request needs more policies than there are labs; a longer list is cut. */
export const MAX_POLICIES = 8;

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const boundedInt = (v, { min, max }) => (Number.isInteger(v) && v >= min && v <= max ? v : undefined);

/**
 * The lab a model id belongs to, or undefined. The id is judged lower-cased
 * and without OpenRouter's `~` alias prefix, as upstreamBinding.mjs judges it.
 *
 * `openai`: the `openai/` namespace, except the open-weight `gpt-oss` family,
 * which third parties host and OpenAI does not police.
 *
 * `google`: the `google/` namespace, except the open-weight `gemma` family,
 * for the same reason.
 */
export function labOfModel(model) {
  if (typeof model !== 'string') return undefined;
  let id = model.toLowerCase();
  if (id.startsWith('~')) id = id.slice(1);
  if (id.startsWith('openai/') && !id.startsWith('openai/gpt-oss')) return 'openai';
  if (id.startsWith('google/') && !id.startsWith('google/gemma')) return 'google';
  return undefined;
}

/** OpenRouter's Auto Router picks the model itself, so the request may reach any lab. */
function isRouterChoice(model) {
  return typeof model === 'string' && model.toLowerCase().startsWith('openrouter/auto');
}

function thresholdsOf(value) {
  if (!isPlainObject(value)) return undefined;
  const out = {};
  let n = 0;
  for (const [category, threshold] of Object.entries(value)) {
    if (n >= MAX_CATEGORIES) break;
    if (!CATEGORY_RE.test(category)) continue;
    if (typeof threshold !== 'number' || !(threshold > 0) || threshold > 1) continue;
    out[category] = threshold;
    n++;
  }
  return n > 0 ? out : undefined;
}

/**
 * hp's `moderation` member, validated. Every policy is checked on its own and
 * an invalid one is dropped, never repaired: unknown moderator, a lab the
 * moderator may not receive, an unknown mode, or a size or timeout outside the
 * bounds. `enforce` without usable thresholds is dropped too, since it could
 * refuse nothing. At most one policy per lab (the first).
 *
 * @returns {Array<{lab:string, moderator:string, mode:'observe'|'enforce', max_chars:number, timeout_ms:number, thresholds?:Record<string,number>}>}
 */
export function parseModerationPolicies(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const p of value.slice(0, MAX_POLICIES)) {
    if (!isPlainObject(p)) continue;
    const labs = Object.hasOwn(MODERATOR_LABS, p.moderator) ? MODERATOR_LABS[p.moderator] : undefined;
    if (!labs || typeof p.lab !== 'string' || !labs.includes(p.lab) || seen.has(p.lab)) continue;
    if (!MODERATION_MODES.includes(p.mode)) continue;
    const maxChars = boundedInt(p.max_chars, MAX_CHARS_BOUNDS);
    const timeoutMs = boundedInt(p.timeout_ms, TIMEOUT_MS_BOUNDS);
    if (maxChars === undefined || timeoutMs === undefined) continue;
    const thresholds = thresholdsOf(p.thresholds);
    if (p.mode === 'enforce' && !thresholds) continue;
    seen.add(p.lab);
    out.push({
      lab: p.lab,
      moderator: p.moderator,
      mode: p.mode,
      max_chars: maxChars,
      timeout_ms: timeoutMs,
      ...(p.mode === 'enforce' ? { thresholds } : {}),
    });
  }
  return out;
}

/**
 * The policy that applies to a request about to be sent, or undefined.
 *
 * Judged on the model the enclave is sending: `payload.model`, plus the
 * `models` and `fallbacks` entries OpenRouter may serve instead. A request
 * the Auto Router will place may reach any lab, so every policy is a
 * candidate: the same over-inclusion as routing.mjs mayReachOpenAi, which
 * attaches the OpenAI safety identifier to those requests for the same reason.
 *
 * One request is screened once. When it may reach more than one listed lab,
 * a policy in `enforce` is preferred over one in `observe` (a lab that
 * refuses must not be skipped because another only watches); among equals,
 * hp's order decides.
 */
export function policyForPayload(policies, payload) {
  if (!Array.isArray(policies) || policies.length === 0 || !isPlainObject(payload)) return undefined;
  const ids = [payload.model];
  if (Array.isArray(payload.models)) ids.push(...payload.models);
  if (Array.isArray(payload.fallbacks)) ids.push(...payload.fallbacks.map((f) => (typeof f === 'string' ? f : f?.model)));
  let candidates = policies;
  if (!ids.some(isRouterChoice)) {
    const labs = new Set(ids.map(labOfModel).filter(Boolean));
    candidates = policies.filter((p) => labs.has(p.lab));
  }
  return candidates.find((p) => p.mode === 'enforce') ?? candidates[0];
}
