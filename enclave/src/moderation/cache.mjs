/**
 * Verdict cache for moderated text.
 *
 * An agent loop resends the same system prompt and first message on every
 * turn. Their verdict does not change between turns, so it is kept, keyed by
 * a SHA-256 of the moderator's name and the exact text screened. A long agent
 * session then costs one moderator call for its first turn and none after,
 * which is also what keeps the moderator's rate limit out of reach.
 *
 * What is held: a hash, a flag, category scores and a timestamp. Never the
 * text. Per worker process, in memory, gone on restart.
 *
 * Bounded two ways: entries expire after `ttlMs` (a moderator's model is
 * updated over time, so a verdict is not kept forever), and the oldest entry
 * is evicted past `maxEntries`.
 */
import { createHash } from 'node:crypto';

export const DEFAULT_TTL_MS = 60 * 60_000;
export const DEFAULT_MAX_ENTRIES = 4096;

export function verdictKey(moderator, text) {
  return createHash('sha256').update(moderator).update('\0').update(text).digest('hex');
}

export function createVerdictCache({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now() } = {}) {
  // Insertion order is recency order: a hit is re-inserted.
  const entries = new Map();
  return {
    get(key) {
      const e = entries.get(key);
      if (!e) return undefined;
      entries.delete(key);
      if (now() - e.at >= ttlMs) return undefined;
      entries.set(key, e);
      return e.verdict;
    },
    set(key, verdict) {
      entries.delete(key);
      entries.set(key, { verdict, at: now() });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    get size() {
      return entries.size;
    },
  };
}
