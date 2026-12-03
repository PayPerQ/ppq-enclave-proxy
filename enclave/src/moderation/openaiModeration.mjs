/**
 * The `openai-moderation` moderator: OpenAI's moderation endpoint.
 *
 * One text in, one verdict out: the endpoint's own `flagged` and its
 * `category_scores`, reduced to category names of a fixed shape and numbers
 * in [0, 1]. Nothing else of the answer is kept.
 *
 * The endpoint has no cybersecurity category; that kind of request scores
 * under `illicit`. Which categories matter, and at what score, is the
 * policy's business (horse-power sends the thresholds), not this module's.
 *
 * Every failure is a status, never a throw: a moderator that cannot answer
 * must not fail the request it was screening (run.mjs fails open).
 */
import { CATEGORY_RE, MAX_CATEGORIES } from './policy.mjs';

export const OPENAI_MODERATION_HOST = 'api.openai.com';
export const OPENAI_MODERATION_URL = `https://${OPENAI_MODERATION_HOST}/v1/moderations`;
export const OPENAI_MODERATION_MODEL = 'omni-moderation-latest';

/** `category_scores`, kept as shaped names and in-range numbers only. */
export function readScores(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  let n = 0;
  for (const [category, score] of Object.entries(value)) {
    if (n >= MAX_CATEGORIES) break;
    if (!CATEGORY_RE.test(category)) continue;
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) continue;
    out[category] = score;
    n++;
  }
  return n > 0 ? out : undefined;
}

/**
 * @param {{fetch: Function, apiKey: string, url?: string, model?: string}} o
 * @returns {{name: string, moderate: (text: string, opts: {timeoutMs: number}) => Promise<{status: 'ok', flagged: boolean, scores: Record<string, number>} | {status: 'timeout'|'rate_limited'|'error'}>}}
 */
export function createOpenAiModerator({ fetch: fetchImpl, apiKey, url = OPENAI_MODERATION_URL, model = OPENAI_MODERATION_MODEL } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  if (typeof apiKey !== 'string' || apiKey === '') throw new TypeError('apiKey is required');
  return {
    name: 'openai-moderation',
    async moderate(text, { timeoutMs }) {
      const ctrl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs);
      try {
        let res;
        try {
          res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ model, input: text }),
            signal: ctrl.signal,
          });
        } catch {
          return { status: timedOut ? 'timeout' : 'error' };
        }
        if (timedOut) return { status: 'timeout' };
        if (res?.status === 429) return { status: 'rate_limited' };
        if (!res?.ok) return { status: 'error' };
        let body;
        try {
          body = await res.json();
        } catch {
          return { status: 'error' };
        }
        const result = Array.isArray(body?.results) ? body.results[0] : undefined;
        const scores = readScores(result?.category_scores);
        if (!result || typeof result.flagged !== 'boolean' || !scores) return { status: 'error' };
        return { status: 'ok', flagged: result.flagged, scores };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
