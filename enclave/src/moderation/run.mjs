/**
 * Run one request's moderation and reduce it to the result that leaves the
 * enclave (horse-power ADR 0005).
 *
 * WHAT LEAVES
 * -----------
 * `runModeration` answers one object, and it is the whole of what horse-power
 * learns: the lab and moderator (closed names), the mode, a status, the
 * moderator's flag, per-category scores between 0 and 1, the highest-scoring
 * category's name, how many parts were screened, their total length, how many
 * verdicts came from the cache, and how long it took. Numbers and closed
 * tokens. No text, no hash of text, and nothing that says which part scored.
 *
 * That is a signal DERIVED from the request's content, which the rest of the
 * enclave's reporting never is. It exists for one purpose (keeping requests
 * that a model lab will flag as abuse from reaching it) and is described in
 * the README next to the claim it qualifies.
 *
 * FAILING OPEN
 * ------------
 * A moderator that times out, is rate limited or errors gives no verdict, and
 * the request goes ahead: in `enforce` too. The alternative makes a third
 * party's outage ours. The status says which it was, so a moderator that is
 * failing shows up in the rows.
 */
import { intentSlices } from './slices.mjs';
import { verdictKey } from './cache.mjs';
import { CATEGORY_RE, MAX_CATEGORIES, MODERATION_MODES, MODERATOR_LABS } from './policy.mjs';

/** How a run ended. `ok`: every screened part has a verdict. */
export const MODERATION_STATUSES = Object.freeze(['ok', 'no_text', 'timeout', 'rate_limited', 'error', 'unavailable']);
/** Which failure names a run when its parts failed differently: the one most worth acting on first. */
const FAILURE_ORDER = ['rate_limited', 'timeout', 'error'];

/** Four decimals: all a threshold needs. */
const round4 = (n) => Math.round(n * 10_000) / 10_000;

/**
 * @param {object} o
 * @param {{lab:string, moderator:string, mode:'observe'|'enforce', max_chars:number, timeout_ms:number, thresholds?:Record<string,number>}} o.policy
 * @param {object} o.body the request body about to be sent
 * @param {'chat'|'responses'|'messages'} o.dialect
 * @param {Record<string, {moderate: Function}>} o.moderators the moderators this process can run, by name
 * @param {{get: Function, set: Function}} o.cache
 * @param {() => number} [o.now]
 * @returns {Promise<object>} the result (see above); never rejects
 */
export async function runModeration({ policy, body, dialect, moderators, cache, now = () => Date.now() }) {
  const base = { lab: policy.lab, moderator: policy.moderator, mode: policy.mode };
  const started = now();
  try {
    const moderator = moderators?.[policy.moderator];
    if (!moderator) return { ...base, status: 'unavailable' };
    const slices = intentSlices(body, dialect, policy.max_chars);
    if (slices.length === 0) return { ...base, status: 'no_text' };

    let cacheHits = 0;
    const verdicts = await Promise.all(
      slices.map(async (slice) => {
        const key = verdictKey(policy.moderator, slice.text);
        const cached = cache.get(key);
        if (cached) {
          cacheHits++;
          return { status: 'ok', ...cached };
        }
        const v = await moderator.moderate(slice.text, { timeoutMs: policy.timeout_ms });
        if (v.status === 'ok') cache.set(key, { flagged: v.flagged, scores: v.scores });
        return v;
      }),
    );

    const counts = {
      parts: slices.length,
      chars: slices.reduce((n, s) => n + s.text.length, 0),
      cache_hits: cacheHits,
      latency_ms: Math.max(0, Math.round(now() - started)),
    };
    const failure = FAILURE_ORDER.find((s) => verdicts.some((v) => v.status === s));
    const answered = verdicts.filter((v) => v.status === 'ok');
    // No verdict at all: nothing to report but why. A partial answer is NOT
    // reported as a verdict either: a clean first message says nothing about
    // the system prompt whose call timed out.
    if (failure) return { ...base, status: failure, ...counts };

    // The request's score for a category is the highest any part scored.
    const scores = {};
    for (const v of answered) {
      for (const [category, score] of Object.entries(v.scores)) {
        if (!(category in scores) || score > scores[category]) scores[category] = score;
      }
    }
    // Rounded first, then read: the top category and the threshold test see
    // the four-decimal scores that are reported (hp rounds its thresholds the
    // same way), so a stored row always explains its own verdict.
    for (const category of Object.keys(scores)) scores[category] = round4(scores[category]);
    let top;
    for (const [category, score] of Object.entries(scores)) {
      if (top === undefined || score > scores[top]) top = category;
    }
    const result = {
      ...base,
      status: 'ok',
      flagged: answered.some((v) => v.flagged === true),
      ...(top !== undefined ? { top_category: top } : {}),
      scores,
      ...counts,
    };
    if (isBlocked(result, policy)) result.blocked = true;
    return result;
  } catch {
    // A bug here must not fail the request it was screening.
    return { ...base, status: 'error' };
  }
}

/**
 * Whether a result refuses its request: `enforce`, a verdict, and a category
 * at or over its threshold. The moderator's own `flagged` does not decide:
 * its cut-offs are not ours, and it flags categories no policy lists.
 */
export function isBlocked(result, policy) {
  if (policy?.mode !== 'enforce' || result?.status !== 'ok' || !policy.thresholds || !result.scores) return false;
  return Object.entries(policy.thresholds).some(([category, threshold]) => (result.scores[category] ?? 0) >= threshold);
}

/** The body a refused caller is answered with (HTTP 400). Names the policy, never the scores. */
export const MODERATION_REFUSAL = Object.freeze({
  status: 400,
  code: 'moderation_blocked',
  message:
    'This request was not sent to the model. Its provider does not permit this kind of request through PayPerQ, ' +
    'and our pre-check flagged it. If this seems wrong, rephrase the request or use a model from a different provider.',
});

const count = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);

/**
 * A result as it may leave the enclave, rebuilt member by member: the
 * containment boundary for the settle and the error report, so neither relies
 * on the object having come from runModeration. A known moderator, a lab that
 * moderator may receive, a known mode and status, or nothing; then booleans,
 * shaped category names, scores in [0, 1] and bounded integers. Anything else
 * is dropped.
 */
export function moderationReport(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const labs = Object.hasOwn(MODERATOR_LABS, result.moderator) ? MODERATOR_LABS[result.moderator] : undefined;
  if (!labs || !labs.includes(result.lab)) return undefined;
  if (!MODERATION_MODES.includes(result.mode) || !MODERATION_STATUSES.includes(result.status)) return undefined;
  const out = { lab: result.lab, moderator: result.moderator, mode: result.mode, status: result.status };
  if (typeof result.flagged === 'boolean') out.flagged = result.flagged;
  if (result.blocked === true) out.blocked = true;
  if (typeof result.top_category === 'string' && CATEGORY_RE.test(result.top_category)) out.top_category = result.top_category;
  if (result.scores && typeof result.scores === 'object' && !Array.isArray(result.scores)) {
    const scores = {};
    let n = 0;
    for (const [category, score] of Object.entries(result.scores)) {
      if (n >= MAX_CATEGORIES) break;
      if (!CATEGORY_RE.test(category) || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) continue;
      scores[category] = round4(score);
      n++;
    }
    if (n > 0) out.scores = scores;
  }
  // `cache_hits` and `latency_ms` stay inside (aggregated on /health): per
  // request they would say that a part repeats text screened earlier.
  for (const [key, max] of [['parts', 64], ['chars', 10_000_000]]) {
    const v = count(result[key], max);
    if (v !== undefined) out[key] = v;
  }
  return out;
}
