/**
 * How the upstream ended the answer, read from the stream's STRUCTURE and
 * never from its text (#468).
 *
 * WHY
 * ---
 * A provider that rejects a request after the 200 is on the wire has only
 * the body left to say so: OpenRouter writes an `error` frame into the stream,
 * Vertex answers with a block reason and no candidates, a moderated
 * completion ends with `finish_reason: content_filter`. Until now the trace
 * said `stream_end: clean` for all of these, the settle billed them, and the
 * reason went to the client and nowhere else — which is how 69 Meta policy
 * rejections in two days were invisible until Meta blocked the account.
 *
 * THE CONTAINMENT RULE (trace.mjs)
 * --------------------------------
 * Everything this module returns is an enum from a fixed vocabulary or a
 * shape-validated token: the OpenAI finish reason (closed set), the
 * provider's native finish reason and block reason (token-shaped, no spaces,
 * no punctuation), an HTTP-shaped error code (three digits) and the
 * provider's name (slug). `error.message` — free text the provider wrote,
 * which can quote the request — is never read. Each key is matched only as a
 * real JSON member (`(?<!\\)"key"`): inside a string value the quote is
 * escaped, so a prompt that spells `"finish_reason": "error"` is not a match.
 *
 * Fed the upstream's OWN frames, before translation: a translator maps an
 * Anthropic `stop_reason: refusal` or a Responses `incomplete_details.reason:
 * content_filter` to a plain `stop` for the client, and its own error frames
 * carry a 502 that is not the provider's verdict. On the raw frames the
 * provider's word survives: `stop_reason` and `incomplete_details.reason` are
 * read alongside the chat-completions fields. A non-streaming JSON body is
 * one line. Lines longer than MAX_LINE_CHARS are inspected only on their
 * tail, where the terminal fields of a JSON body sit, and on their head for
 * the one terminal field that sits there (`incomplete_details` on a Responses
 * object, ahead of `output`); a content delta that long carries no outcome.
 */

import { isLabRefusalCode } from './labRefusal.mjs';

/** OpenAI-style finish reasons the trace reports; anything else is dropped. */
export const FINISH_REASONS = Object.freeze([
  'stop',
  'length',
  'content_filter',
  'tool_calls',
  'function_call',
  'error',
]);
const FINISH_REASON_SET = new Set(FINISH_REASONS);

/** A provider's own enum value: `STOP`, `PROHIBITED_CONTENT`, `end_turn`, `completed`. */
export const OUTCOME_TOKEN_RE = /^[A-Za-z_]{1,40}$/;
/** A provider slug as the trace carries it; the same shape on the hp side. */
export const PROVIDER_SLUG_RE = /^[a-z0-9._-]{1,40}$/;
/** How far past `"error": {` the code and provider are looked for: the object, not the line. */
const ERROR_SPAN_CHARS = 1024;

const MAX_LINE_CHARS = 64 * 1024;
const TAIL_CHARS = 8 * 1024;
const MAX_PENDING_CHARS = 256 * 1024;

const FINISH_RE = /(?<!\\)"finish_reason"\s*:\s*"([a-z_]{1,40})"/g;
/** Anthropic's terminal field on its own frames: end_turn, max_tokens, stop_sequence, tool_use, refusal. */
const STOP_REASON_RE = /(?<!\\)"stop_reason"\s*:\s*"([a-z_]{1,40})"/g;
/** Responses API: `"incomplete_details":{"reason":"content_filter"}` on the terminal object. */
const INCOMPLETE_RE = /(?<!\\)"incomplete_details"\s*:\s*\{\s*"reason"\s*:\s*"([a-z_]{1,40})"/g;
const NATIVE_FINISH_RE = /(?<!\\)"native_finish_reason"\s*:\s*"([A-Za-z_]{1,40})"/g;
const BLOCK_REASON_RE = /(?<!\\)"(?:block_reason|blockReason)"\s*:\s*"([A-Za-z_]{1,40})"/g;
const ERROR_OBJECT_RE = /(?<!\\)"error"\s*:\s*\{/;
/** The whole value, not a prefix: `4294967295` and `"403_policy"` are not codes. */
const ERROR_CODE_RE = /(?<!\\)"code"\s*:\s*(?:"(\d{3})"|(\d{3}))(?=\s*[,}\]])/;
const PROVIDER_NAME_RE = /(?<!\\)"provider_name"\s*:\s*"([A-Za-z0-9 ._-]{1,40})"/;
/**
 * An error object's code when it is a WORD (`"code":"cyber_policy"`), not the
 * HTTP-shaped number above. Kept only when it is a listed lab refusal
 * (labRefusal.mjs): a closed set, so no provider string becomes a trace value.
 */
const ERROR_WORD_RE = /(?<!\\)"code"\s*:\s*"([a-z][a-z0-9_]{0,39})"(?=\s*[,}\]])/;
/**
 * The model declined in its structured refusal field: a `refusal` member
 * holding a non-empty string (chat `message.refusal` / `delta.refusal`, a
 * Responses `refusal` content part or `response.refusal.delta` event). Only
 * that the member is a non-empty string is read, never the string.
 */
const REFUSAL_RE = /(?<!\\)"refusal"\s*:\s*"[^"]/;
/**
 * A Responses `response.refusal.delta` event carries the refusal text in
 * `delta`, with no `refusal` member. The event type is matched exactly, so an
 * ordinary `response.output_text.delta` is not read as one.
 */
/**
 * Anthropic says why it refused in `stop_details` beside `stop_reason:
 * "refusal"`: `{"type":"refusal","category":"cyber","explanation":"…"}`, on
 * the Message object and in a stream's `message_delta`. Only `category` is
 * read, and only to match it against REFUSAL_CATEGORIES: a value not on the
 * list is reported as `other` (Anthropic adds categories), a null as nothing.
 * The explanation is prose and is never read.
 */
export const REFUSAL_CATEGORIES = Object.freeze(['cyber', 'bio', 'frontier_llm', 'reasoning_extraction', 'general_harms', 'cryptanalysis']);
export const REFUSAL_CATEGORY_OTHER = 'other';
const REFUSAL_CATEGORY_SET = new Set(REFUSAL_CATEGORIES);
const STOP_DETAILS_RE = /(?<!\\)"stop_details"\s*:\s*\{/g;
/** The whole string value, escapes included; it is decoded before the list is consulted. */
const CATEGORY_RE = /(?<!\\)"category"\s*:\s*"((?:[^"\\]|\\.)*)"/;
/** A category string that opens and does not close inside the span: longer than the bound. */
const CATEGORY_OPEN_RE = /(?<!\\)"category"\s*:\s*"/;

/** A stop_details category as the trace carries it: a listed word, `other`, or undefined. */
export function refusalCategory(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return REFUSAL_CATEGORY_SET.has(value) ? value : REFUSAL_CATEGORY_OTHER;
}

/**
 * The category inside one `stop_details` object's text. A string the list
 * does not hold is `other`, whatever its length or spelling; a JSON-escaped
 * spelling of a listed word (`"\u0063yber"`) is that word. Null or absent: undefined.
 */
function categoryOf(span) {
  const raw = span.match(CATEGORY_RE)?.[1];
  if (raw === undefined) return CATEGORY_OPEN_RE.test(span) ? REFUSAL_CATEGORY_OTHER : undefined;
  if (!raw.includes('\\')) return refusalCategory(raw);
  try {
    return refusalCategory(JSON.parse(`"${raw}"`));
  } catch {
    return REFUSAL_CATEGORY_OTHER;
  }
}

/** Where the LAST `stop_details` object opens on the line and whether it closes on it. */
function openStopDetails(text) {
  let m;
  let start = -1;
  STOP_DETAILS_RE.lastIndex = 0;
  while ((m = STOP_DETAILS_RE.exec(text)) !== null) start = m.index + m[0].length - 1;
  if (start === -1) return null;
  return { start, ...objectSpan(text, start) };
}

/** The category of the LAST `stop_details` object on the line, or undefined. */
function readStopDetails(text) {
  const open = openStopDetails(text);
  return open ? categoryOf(open.span) : undefined;
}

/**
 * What the HEAD of an oversized line says. A Responses object puts
 * `incomplete_details` ahead of `output`, so on a long answer the provider's
 * filter verdict is at the front of the line and the tail never shows it.
 */
function readLineHead(head) {
  return lastMatch(INCOMPLETE_RE, head) === 'content_filter' ? { finish_reason: 'content_filter' } : {};
}

const REFUSAL_DELTA_TYPE_RE = /(?<!\\)"type"\s*:\s*"response\.refusal\.delta"/;
const NONEMPTY_DELTA_RE = /(?<!\\)"delta"\s*:\s*"[^"]/;

function lastMatch(re, text) {
  let m;
  let last;
  re.lastIndex = 0;
  while ((m = re.exec(text)) !== null) last = m[1];
  return last;
}

/**
 * The text of the JSON object that opens at `text[start]` (a `{`), up to its
 * matching brace, string-aware so a brace inside a string value does not end
 * it; at most ERROR_SPAN_CHARS. The error object's own members are read from
 * this span and nothing outside it — a `code` on a later sibling is not the
 * error's code.
 */
export function objectSpan(text, start) {
  let depth = 0;
  let inString = false;
  const end = Math.min(text.length, start + ERROR_SPAN_CHARS);
  for (let i = start; i < end; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return { span: text.slice(start, i + 1), complete: true };
  }
  // Unbalanced within the text (the object continues on a later line, or is
  // longer than the bound): what we have, flagged so the caller can wait for
  // the rest while the bound allows.
  return { span: text.slice(start, end), complete: end >= start + ERROR_SPAN_CHARS };
}

/** `Google AI Studio` → `google-ai-studio`; anything outside the slug shape is dropped. */
export function providerSlug(name) {
  if (typeof name !== 'string') return undefined;
  const slug = name.trim().toLowerCase().replace(/\s+/g, '-');
  return PROVIDER_SLUG_RE.test(slug) ? slug : undefined;
}

/**
 * Read the outcome fields from one frame line. Pure; returns the members it
 * found (last occurrence wins within the line), nothing for a content delta.
 */
export function readOutcomeLine(line) {
  const long = line.length > MAX_LINE_CHARS;
  const text = long ? line.slice(-TAIL_CHARS) : line;
  const out = long ? readLineHead(line.slice(0, TAIL_CHARS)) : {};
  const finish = lastMatch(FINISH_RE, text);
  if (finish !== undefined && FINISH_REASON_SET.has(finish)) out.finish_reason = finish;
  const native = lastMatch(NATIVE_FINISH_RE, text) ?? lastMatch(STOP_REASON_RE, text);
  if (native !== undefined && OUTCOME_TOKEN_RE.test(native)) out.native_finish_reason = native;
  // A Responses object that ended on the provider's filter: the chat-shaped
  // field the client sees is `stop`, the provider's reason is here.
  const incomplete = lastMatch(INCOMPLETE_RE, text);
  if (incomplete === 'content_filter') out.finish_reason = 'content_filter';
  if (REFUSAL_RE.test(text) || (REFUSAL_DELTA_TYPE_RE.test(text) && NONEMPTY_DELTA_RE.test(text))) out.refusal = true;
  const category = readStopDetails(text);
  if (category !== undefined) out.refusal_category = category;
  const block = lastMatch(BLOCK_REASON_RE, text);
  if (block !== undefined && OUTCOME_TOKEN_RE.test(block)) out.block_reason = block;
  const errAt = text.search(ERROR_OBJECT_RE);
  if (errAt !== -1) {
    const { span: after } = objectSpan(text, text.indexOf('{', errAt));
    Object.assign(out, readErrorObject(after));
  }
  return out;
}

/** The members the trace keeps from one error object's text. */
function readErrorObject(after) {
  const out = {};
  const code = after.match(ERROR_CODE_RE);
  if (code) out.error_code = Number(code[1] ?? code[2]);
  const provider = providerSlug(after.match(PROVIDER_NAME_RE)?.[1]);
  if (provider) out.error_provider = provider;
  const word = after.match(ERROR_WORD_RE)?.[1];
  if (isLabRefusalCode(word)) out.error_type = word;
  return out;
}

/** Where an error object opens on this line and whether it closes on it. */
function openError(text) {
  const errAt = text.search(ERROR_OBJECT_RE);
  if (errAt === -1) return null;
  const start = text.indexOf('{', errAt);
  return { start, ...objectSpan(text, start) };
}

/**
 * Line-buffering accumulator over the upstream's frames. `feed` takes each
 * chunk; `finish` flushes a trailing partial line and returns the outcome, or
 * undefined when no frame carried one. Later frames override earlier ones
 * member by member: the terminal chunk's finish reason is the one that counts.
 */
export class UpstreamOutcomeDetector {
  constructor() {
    this.pending = '';
    this.decoder = new TextDecoder();
    this.state = {};
    this.gaveUp = false;
    // A pretty-printed body (Vertex) opens `"error": {` on one line and puts
    // the code on the next: the object's text is carried across lines until
    // it closes or the bound is reached, then read once.
    this.errorCarry = null;
    // The same for a pretty-printed `"stop_details": {` and its category.
    this.detailsCarry = null;
    // The pending line was already cut to its tail once: its head has been read.
    this.headRead = false;
  }

  _line(line) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length === 0) return;
    if (this.errorCarry !== null) {
      const joined = this.errorCarry + '\n' + line;
      const { span, complete } = objectSpan(joined, 0);
      if (complete || joined.length >= ERROR_SPAN_CHARS) {
        Object.assign(this.state, readErrorObject(span));
        this.errorCarry = null;
      } else {
        this.errorCarry = joined;
      }
      return;
    }
    // A line that continues a `stop_details` object is still read for the
    // other members: `"category":"cyber"}, "stop_reason":"refusal"}` closes
    // the object and names the stop reason on the same line.
    let closed;
    if (this.detailsCarry !== null) {
      const joined = this.detailsCarry + '\n' + line;
      const { span, complete } = objectSpan(joined, 0);
      if (complete || joined.length >= ERROR_SPAN_CHARS) {
        closed = span;
        this.detailsCarry = null;
      } else {
        this.detailsCarry = joined;
      }
    }
    Object.assign(this.state, readOutcomeLine(line));
    if (closed !== undefined) this._category(closed);
    const open = openError(line);
    if (open && !open.complete) this.errorCarry = line.slice(open.start);
    if (this.detailsCarry === null && closed === undefined && line.length <= MAX_LINE_CHARS) {
      const details = openStopDetails(line);
      if (details && !details.complete) this.detailsCarry = line.slice(details.start);
    }
  }

  _category(span) {
    const category = categoryOf(span);
    if (category !== undefined) this.state.refusal_category = category;
  }

  /** @param {Uint8Array|string} chunk */
  feed(chunk) {
    if (this.gaveUp) return;
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    let start = 0;
    let nl;
    while ((nl = text.indexOf('\n', start)) !== -1) {
      this._line(this.pending + text.slice(start, nl));
      this.pending = '';
      this.headRead = false;
      start = nl + 1;
    }
    this.pending += text.slice(start);
    if (this.pending.length > MAX_PENDING_CHARS) {
      // A single line past the bound is a content delta or a JSON body we
      // will read on its tail at finish; keep only that tail. Its head is
      // read here, once, before it is let go.
      if (!this.headRead) {
        Object.assign(this.state, readLineHead(this.pending.slice(0, TAIL_CHARS)));
        this.headRead = true;
      }
      this.pending = this.pending.slice(-TAIL_CHARS);
    }
  }

  /** @returns {object|undefined} the outcome members seen, or undefined when none. */
  finish() {
    if (this.pending.length > 0) {
      this._line(this.pending);
      this.pending = '';
    }
    if (this.errorCarry !== null) {
      Object.assign(this.state, readErrorObject(this.errorCarry));
      this.errorCarry = null;
    }
    if (this.detailsCarry !== null) {
      this._category(this.detailsCarry);
      this.detailsCarry = null;
    }
    this.gaveUp = true;
    return Object.keys(this.state).length > 0 ? { ...this.state } : undefined;
  }
}
