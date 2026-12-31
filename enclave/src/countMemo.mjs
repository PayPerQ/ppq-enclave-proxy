/**
 * Token counts already computed, kept per worker (horse-power #1771).
 *
 * An agent conversation resends its whole history each turn, so the input
 * measure (inputEstimate.mjs) tokenized the same messages again and again:
 * about a second of CPU for a 2M-character request on a worker that had not
 * seen it. The count of one serialized message is a pure function of its
 * text, so it is kept and reused.
 *
 * What is kept: a 16-byte keyed hash and an integer. The hash covers a random
 * per-process salt, the caller's credential key and the text, so an entry
 * answers only for the credential that produced it and means nothing outside
 * this process. No text is kept. Entries are written only after horse-power
 * authorized the request (`commit`), so a caller without a valid credential
 * adds none. An entry unused for two rotation periods is gone.
 */

import { createHash, randomBytes } from 'node:crypto';

/** Shorter texts are cheaper to count than to keep. */
export const MEMO_MIN_CHARS = 512;
/** Entries in one generation; two generations exist at most. */
export const MEMO_MAX_ENTRIES = 100_000;
/** A generation's age before it is retired. */
export const MEMO_ROTATE_MS = 15 * 60_000;

const KEY_BYTES = 16;

/**
 * @param {object} [opts]
 * @param {number} [opts.maxEntries]
 * @param {number} [opts.rotateMs]
 * @param {() => number} [opts.now]
 * @param {Buffer} [opts.salt]
 */
export function createCountMemo({
  maxEntries = MEMO_MAX_ENTRIES,
  rotateMs = MEMO_ROTATE_MS,
  now = Date.now,
  salt = randomBytes(32),
} = {}) {
  let current = new Map();
  let previous = new Map();
  let rotatedAt = now();
  const totals = { hits: 0, misses: 0, rotations: 0 };

  function rotateIfDue() {
    const age = now() - rotatedAt;
    if (current.size < maxEntries && age < rotateMs) return;
    // Two periods without a rotation: nothing here was used in that time.
    previous = age >= 2 * rotateMs ? new Map() : current;
    current = new Map();
    rotatedAt = now();
    totals.rotations += 1;
  }

  function get(key) {
    let count = current.get(key);
    if (count === undefined) {
      count = previous.get(key);
      if (count !== undefined) current.set(key, count);
    }
    if (count === undefined) totals.misses += 1;
    else totals.hits += 1;
    return count;
  }

  return {
    /**
     * One request's view. `credentialKey` is balanceBackoff's
     * presentedCredentialKey; without one there is nothing to scope entries
     * to and the request is counted as before (null).
     */
    forCredential(credentialKey) {
      if (typeof credentialKey !== 'string' || credentialKey === '') return null;
      rotateIfDue();
      const pending = [];
      return {
        /** The entry key for `text`, or null when it is too short to keep. */
        keyOf(text) {
          if (typeof text !== 'string' || text.length < MEMO_MIN_CHARS) return null;
          return createHash('sha256')
            .update(salt)
            .update(credentialKey)
            .update('\0')
            .update(text)
            .digest()
            .subarray(0, KEY_BYTES)
            .toString('latin1');
        },
        get(key) {
          return key === null ? undefined : get(key);
        },
        /** Remembers a count for this request; stored on `commit`. */
        note(key, tokens) {
          if (key !== null && Number.isInteger(tokens) && tokens >= 0) pending.push(key, tokens);
        },
        /** Called once horse-power has authorized the request. */
        commit() {
          for (let i = 0; i < pending.length; i += 2) current.set(pending[i], pending[i + 1]);
          pending.length = 0;
        },
      };
    },
    /** Integers only, for `/health`. */
    snapshot() {
      return { entries: current.size + previous.size, ...totals };
    },
  };
}
