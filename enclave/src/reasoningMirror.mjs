/**
 * Reasoning field parity for the Fireworks direct path (#256).
 *
 * WHY
 * ---
 * Fireworks returns a reasoning model's thinking under `reasoning_content`
 * (the DeepSeek/Moonshot wire shape). OpenRouter relays the same thinking as
 * `reasoning` plus a `reasoning_details` array. api.ppq.ai promises the
 * OpenRouter shape, and an OpenRouter-native client reads ONLY those two
 * members: on a direct turn it shows nothing, and it has nothing to replay
 * on the next turn. Kimi K3 then stops thinking on tool-loop continuation
 * turns (measured 2026-09-30: 0 reasoning tokens on 7/7 continuation turns
 * with no replay; thinking resumed with replay). Which route a turn takes
 * varies per request, so the same user watches reasoning appear and vanish.
 *
 * WHAT
 * ----
 * On a Fireworks-direct response, every chat chunk (stream delta) or message
 * (non-streaming body) that carries `reasoning_content` gets `reasoning` and
 * `reasoning_details` mirrored beside it. `reasoning_content` is kept, so a
 * Fireworks-shaped client (opencode, the Vercel AI SDK) is unaffected.
 *
 * FAIL-OPEN
 * ---------
 * Only a `data: {…}` line that parses as a chat chunk AND names
 * `reasoning_content` or carries the Vertex thought flag is re-serialized; every other line passes through
 * unchanged — comments, `[DONE]`, error frames, and any line longer than
 * MAX_LINE_CHARS. (Like the rewriter in rebrand.mjs, the stream is decoded
 * and re-encoded as UTF-8, so "unchanged" holds for valid UTF-8, which is
 * what every upstream sends.) A non-streaming body is buffered for one
 * rewrite at the end; past MAX_JSON_BODY_BYTES it is flushed raw and the
 * rest passes through. horse-power carries the same logic in
 * utils/reasoningMirrorStream.ts; hp's enclaveReasoningMirrorConformance
 * test holds the two equal.
 *
 * VERTEX THOUGHTS (#432)
 * ----------------------
 * Vertex's OpenAI-compatible surface, asked for thoughts (upstreams.mjs sets
 * `extra_body.google.thinking_config.include_thoughts`), streams each thought
 * as a chunk whose `delta.content` IS the thought and whose
 * `delta.extra_content.google.thought` is `true`; a non-streaming body carries
 * the thoughts as a `<think>…</think>` prefix of `message.content` with the
 * same flag on the message. Forwarded as-is a client would print the thinking
 * as answer text, so a flagged part has its thought lifted out of `content`
 * into `reasoning_content` first and the mirror above then gives it the
 * OpenRouter shape (`content: ""` + `reasoning`, exactly what OpenRouter emits
 * for the same model). One dialect-agnostic pass: Fireworks never sends the
 * Google flag, Vertex never sends `reasoning_content`. The `thought_signature`
 * chunk is not a thought and passes through untouched.
 *
 * CONTENT-FREE
 * ------------
 * Text is parsed only to be re-emitted to the same client. Nothing is
 * retained past feed()/finish(), logged, or exported.
 */

import { FIREWORKS_WIRE_PROVIDERS } from './eligibility.mjs';

/** Longest SSE line rewritten; a longer one passes through raw. */
export const MAX_LINE_CHARS = 1_000_000;
/** Largest non-streaming body rewritten, in UTF-8 bytes; a larger one passes through raw. */
export const MAX_JSON_BODY_BYTES = 16_000_000;

/**
 * What every Vertex thought part carries, in any JSON spacing; a line that
 * does not match is never parsed for one. Structural validation
 * (`extra_content.google.thought === true`) still decides after parsing.
 */
export const THOUGHT_FLAG = /"thought"\s*:\s*true/;

/**
 * Chat-completions answers that go through the mirror: the Fireworks wire
 * (`reasoning_content`, #256) and Vertex (thought parts, #432). One gate for
 * server.mjs, so a provider is added here and nowhere else.
 */
// `venice-claude` (horse-power #1571) streams `reasoning_content` beside its
// own `reasoning_details`; only `reasoning` is added.
export const REASONING_MIRROR_PROVIDERS = new Set([...FIREWORKS_WIRE_PROVIDERS, 'vertex', 'venice-claude']);
const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/**
 * Lift a Vertex thought out of `content` into `reasoning_content`, in place
 * (#432). A streaming delta flagged `extra_content.google.thought` is a thought
 * whole: its content moves and `content` is left `""`, whatever it says. A
 * non-streaming message (`message: true`) carries the thoughts as a
 * `<think>…</think>` prefix: the inside moves, the answer after the close tag
 * stays as `content`. A part that already names `reasoning_content` is left
 * alone. Returns true when something changed.
 */
export function liftVertexThought(part, { message = false } = {}) {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
  if (part.extra_content?.google?.thought !== true) return false;
  if (typeof part.content !== 'string' || typeof part.reasoning_content === 'string') return false;
  const content = part.content;
  if (message && content.startsWith(THINK_OPEN)) {
    const close = content.indexOf(THINK_CLOSE, THINK_OPEN.length);
    if (close >= 0) {
      part.reasoning_content = content.slice(THINK_OPEN.length, close).replace(/^\n/, '');
      part.content = content.slice(close + THINK_CLOSE.length).replace(/^\n+/, '');
      return true;
    }
  }
  part.reasoning_content = content;
  part.content = '';
  return true;
}

/**
 * Mirror `reasoning_content` on one delta or message object, in place.
 * Never overwrites a `reasoning` or `reasoning_details` the upstream set.
 * Returns true when something changed.
 */
export function mirrorReasoningInto(part, { message = false } = {}) {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
  let changed = liftVertexThought(part, { message });
  const text = part.reasoning_content;
  if (typeof text !== 'string') return changed;
  if (part.reasoning === undefined || part.reasoning === null) {
    part.reasoning = text;
    changed = true;
  }
  if (text !== '' && part.reasoning_details === undefined) {
    part.reasoning_details = [{ type: 'reasoning.text', text, format: 'unknown', index: 0 }];
    changed = true;
  }
  return changed;
}

/** Mirror across every choice of a parsed chat chunk or body. */
export function mirrorReasoningInChunk(obj) {
  const choices = obj?.choices;
  if (!Array.isArray(choices)) return false;
  let changed = false;
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue;
    if (mirrorReasoningInto(choice.delta)) changed = true;
    if (mirrorReasoningInto(choice.message, { message: true })) changed = true;
  }
  return changed;
}

/**
 * Rewrite one SSE line (no trailing newline). Returns the input string itself
 * whenever there is nothing to do, so a caller can cheaply detect a no-op.
 */
export function mirrorReasoningLine(line) {
  if (line.length > MAX_LINE_CHARS || !line.startsWith('data:')) return line;
  const payload = line.slice(5).trim();
  if (!payload.startsWith('{') || !(payload.includes('reasoning_content') || THOUGHT_FLAG.test(payload))) return line;
  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return line;
  }
  if (!mirrorReasoningInChunk(obj)) return line;
  return `data: ${JSON.stringify(obj)}`;
}

/** Rewrite a whole non-streaming JSON body; the input itself when a no-op. */
export function mirrorReasoningJson(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BODY_BYTES || !(text.includes('reasoning_content') || THOUGHT_FLAG.test(text))) return text;
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return text;
  }
  if (!mirrorReasoningInChunk(obj)) return text;
  return JSON.stringify(obj);
}

/**
 * Chunked rewriter for one response. `sse: true` works line by line and
 * forwards each complete line as it arrives; `sse: false` holds the body for
 * a single rewrite in finish().
 */
export class ReasoningMirror {
  constructor({ sse }) {
    this.sse = sse === true;
    this.buffer = '';
    this.bufferBytes = 0;
    this.skippingLine = false;
    this.passthrough = false;
    this.decoder = new TextDecoder();
  }

  /** Feed a response chunk; returns the bytes safe to forward now. */
  feed(chunk) {
    const s = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    if (this.passthrough) return Buffer.from(s, 'utf8');
    if (!this.sse) {
      this.buffer += s;
      // Bytes as they arrived, not String.length: a CJK-heavy body is three
      // bytes per character, and the bound is on memory, not characters.
      this.bufferBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
      if (this.bufferBytes > MAX_JSON_BODY_BYTES) {
        // Too big to rewrite: release what is held and stop buffering.
        const out = Buffer.from(this.buffer, 'utf8');
        this.buffer = '';
        this.passthrough = true;
        return out;
      }
      return Buffer.alloc(0);
    }
    return Buffer.from(this._feedSse(s), 'utf8');
  }

  _feedSse(s) {
    let out = '';
    let rest = s;
    if (this.skippingLine) {
      // The rest of an overlong line goes out raw; resume at its newline.
      const nl = rest.indexOf('\n');
      if (nl < 0) return rest;
      out += rest.slice(0, nl + 1);
      rest = rest.slice(nl + 1);
      this.skippingLine = false;
    }
    this.buffer += rest;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';
    for (const line of lines) out += `${this._line(line)}\n`;
    if (this.buffer.length > MAX_LINE_CHARS) {
      out += this.buffer;
      this.buffer = '';
      this.skippingLine = true;
    }
    return out;
  }

  _line(line) {
    // Preserve a CRLF terminator exactly.
    if (line.endsWith('\r')) return `${mirrorReasoningLine(line.slice(0, -1))}\r`;
    return mirrorReasoningLine(line);
  }

  /** Flush at end of stream. */
  finish() {
    const tail = this.decoder.decode();
    if (this.passthrough) return Buffer.from(tail, 'utf8');
    if (!this.sse) {
      const body = this.buffer + tail;
      this.buffer = '';
      return Buffer.from(mirrorReasoningJson(body), 'utf8');
    }
    let out = this.skippingLine ? tail : this._feedSse(tail);
    if (this.buffer !== '') {
      // A final line with no newline (never the case for well-formed SSE).
      out += this._line(this.buffer);
      this.buffer = '';
    }
    return Buffer.from(out, 'utf8');
  }
}
