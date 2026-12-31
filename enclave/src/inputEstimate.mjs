/**
 * Input-size measurement for horse-power's pre-flight balance check (#171).
 *
 * hp bounds a request's INPUT cost at /enclave/authorize, before the upstream
 * is paid. It used to receive only the serialized length of `messages`, which
 * it divided by two. That bound failed in both directions (measured
 * 2026-09-17 against real `prompt_tokens` on 8 models):
 *   - base64 images/files counted as text, so one attachment read as millions
 *     of tokens and affordable private-mode requests were refused (402 → the
 *     browser silently fell back to the NON-private path);
 *   - it still UNDER-counted Claude's tokenizer on symbol-dense text (0.37×).
 *
 * So the enclave counts text with a real tokenizer and reports media parts
 * separately, by size. It deliberately knows nothing about model families:
 * o200k is exact for OpenAI and within a few percent for DeepSeek/Kimi/Grok on
 * ordinary text, and hp owns the per-family correction (Claude, Gemini, …)
 * along with the catalog. New models and retuned factors need no rotation.
 *
 * Everything returned is a count: no content leaves the enclave.
 */

/** Text beyond this is not tokenized in one request. hp then falls back to
 *  the byte bound. Bounds the CPU spent per request. With a count memo
 *  (countMemo.mjs) the bound is on the text not already counted, so a longer
 *  conversation is measured once its earlier messages are known. */
export const MAX_TOKENIZE_CHARS = 2_000_000;

/** A request whose uncounted text exceeds the bound still counts this much of
 *  it for the memo, so the conversation is measured a few turns later. */
export const MAX_WARM_CHARS = 400_000;

/** Above this (twice the largest context window in characters) nothing is
 *  hashed or counted. */
export const MAX_MEASURE_CHARS = 8_000_000;

/**
 * BPE cost is QUADRATIC in the length of a run without whitespace: measured, an
 * 8k-char run of one letter takes 29 ms, 16k 113 ms, 64k seconds. Any user
 * controls that input, so text is counted in slices this short (a 2k run costs
 * ~2.5 ms). Cuts shift a count by at most two tokens each, upward (+0.2–0.4% on prose),
 * which is noise next to hp's family factors.
 */
export const TOKENIZE_SLICE_CHARS = 2_000;

/**
 * Counting runs BEFORE hp has authenticated the caller (it is an input to that
 * call), so a forged credit id can make a worker tokenize up to
 * MAX_TOKENIZE_CHARS. Yielding every this-many chars keeps other streams on the
 * worker flowing meanwhile.
 */
export const YIELD_EVERY_CHARS = 64_000;

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

let tokenizerPromise = null;

/**
 * Loads the o200k encoder once per process. ~120 ms and ~90 MB, so serving
 * processes call this at startup instead of paying it on a user's request.
 * Resolves to null if the module cannot load: counting is an optimisation of
 * a spend check, never a reason to fail a request.
 */
export function loadTokenizer() {
  tokenizerPromise ??= import('gpt-tokenizer/encoding/o200k_base').then(
    (m) => m.countTokens,
    () => null,
  );
  return tokenizerPromise;
}

/** Decoded byte size of a base64 string or `data:` URL (padding ignored). */
export function base64DecodedBytes(value) {
  if (typeof value !== 'string') return 0;
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1;
  const b64 = comma >= 0 ? value.slice(comma + 1) : value;
  let len = b64.length;
  while (len > 0 && (b64[len - 1] === '=' || b64[len - 1] === '\n' || b64[len - 1] === '\r')) len--;
  return Math.floor((len * 3) / 4);
}

/**
 * A copy of one content part with its media payload removed, tallied into
 * `media`. Unknown part types are returned untouched, so they are counted as
 * text: an over-count is the safe direction for a spend check.
 */
function stripMediaPart(part, media) {
  if (!part || typeof part !== 'object') return part;
  switch (part.type) {
    case 'image_url':
      media.image_parts++;
      return { type: part.type };
    case 'image': // Anthropic-shaped part, occasionally sent to chat completions
      media.image_parts++;
      return { type: part.type };
    case 'input_audio':
      media.audio_bytes += base64DecodedBytes(part.input_audio?.data);
      return { type: part.type };
    case 'file': {
      const f = part.file;
      if (typeof f?.file_data === 'string') {
        media.file_bytes += base64DecodedBytes(f.file_data);
        return { type: part.type, filename: f.filename };
      }
      // A file the enclave cannot size: a URL the provider will fetch, or the
      // id of a file uploaded to the provider earlier. Neither carries bytes
      // through here, yet the provider bills the whole document as input. Oct
      // 17-19 security reports (saputraginan222): an 8,045-token document sent
      // as a Messages `document` block with a non-base64 source measured as
      // 26 tokens, so the authorize bound was passed at a fraction of the true
      // size. The reference string itself counts as text (over-count is the
      // safe direction) and the part is tallied in `url_parts` so hp can bound
      // it its own way; the base64 case above is unchanged.
      if (typeof f?.file_url === 'string' || typeof f?.file_id === 'string') {
        media.url_parts++;
        return { type: part.type, filename: f.filename, file_url: f.file_url, file_id: f.file_id };
      }
      return { type: part.type, filename: f?.filename };
    }
    default:
      return part;
  }
}

/**
 * Measures a chat-completions payload for hp's authorize bound.
 *
 * Returns `{ message_count, image_parts, file_bytes, audio_bytes, url_parts,
 * input_tokens_o200k }`. `input_tokens_o200k` is absent when the text is too
 * large or the tokenizer is unavailable, which tells hp to use `input_bytes`.
 * `url_parts` counts file parts given by URL or provider file id: documents
 * the provider bills in full but whose bytes never pass through here (an
 * older hp ignores the field). Never throws.
 *
 * The count covers each message serialized as JSON with media blanked — not
 * just its text — so tool calls, tool results, names, reasoning blocks and any
 * field added later are all included. JSON punctuation over-counts a few
 * tokens per message; hp adds its own per-message overhead on top.
 *
 * `memo` (countMemo.mjs `forCredential`) supplies counts of texts measured
 * before and receives the new ones. A text's count is the sum over its own
 * slices, so a remembered count equals a fresh one.
 */
export async function measureInput(payload, { memo = null } = {}) {
  const media = { image_parts: 0, file_bytes: 0, audio_bytes: 0, url_parts: 0 };
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const out = { message_count: messages.length, ...media };
  try {
    const texts = [];
    for (const m of messages) {
      if (m && typeof m === 'object' && Array.isArray(m.content)) {
        texts.push(JSON.stringify({ ...m, content: m.content.map((p) => stripMediaPart(p, media)) }));
      } else {
        texts.push(JSON.stringify(m ?? null));
      }
    }
    // Tool definitions are billed input too, and were never in the old bound.
    if (Array.isArray(payload?.tools) && payload.tools.length) texts.push(JSON.stringify(payload.tools));
    Object.assign(out, media);

    const totalChars = texts.reduce((n, t) => n + t.length, 0) + texts.length;
    if (totalChars > (memo ? MAX_MEASURE_CHARS : MAX_TOKENIZE_CHARS)) return out;
    // Texts counted before cost a hash; the rest are tokenized.
    let tokens = 0;
    let uncountedChars = 0;
    const uncounted = [];
    for (const t of texts) {
      const key = memo ? memo.keyOf(t) : null;
      const known = memo ? memo.get(key) : undefined;
      if (known !== undefined) {
        tokens += known;
      } else {
        uncounted.push(t, key);
        uncountedChars += t.length + 1;
      }
    }
    // Too much new text for one request: count part of it for the memo and
    // report no total, as before.
    const complete = uncountedChars <= MAX_TOKENIZE_CHARS;
    let budget = complete ? Infinity : MAX_WARM_CHARS;
    const countTokens = uncounted.length ? await loadTokenizer() : null;
    if (uncounted.length && !countTokens) return out;
    // User text may contain special-token strings like "<|endoftext|>". The
    // library throws on them by default, which would let any user push their own
    // request off the precise bound; count them as ordinary text instead.
    const opts = { disallowedSpecial: new Set() };
    let sinceYield = 0;
    for (let u = 0; u < uncounted.length; u += 2) {
      const t = uncounted[u];
      if (t.length > budget) continue;
      budget -= t.length;
      let n = 0;
      for (let i = 0; i < t.length || i === 0; i += TOKENIZE_SLICE_CHARS) {
        const slice = t.slice(i, i + TOKENIZE_SLICE_CHARS);
        if (sinceYield + slice.length > YIELD_EVERY_CHARS) {
          await yieldToEventLoop();
          sinceYield = 0;
        }
        n += countTokens(slice, opts);
        sinceYield += slice.length;
      }
      tokens += n;
      if (memo) memo.note(uncounted[u + 1], n);
    }
    if (!complete) return out;
    // One separator token per message boundary, as the joined text counted.
    out.input_tokens_o200k = tokens + Math.max(0, texts.length - 1);
  } catch {
    // Malformed payload shapes: return what was tallied; hp falls back.
  }
  return out;
}
