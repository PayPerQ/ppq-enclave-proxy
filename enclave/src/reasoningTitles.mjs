/**
 * Step titles for Claude's reasoning, for the web app's step list.
 *
 * WHY
 * ---
 * The web app lists a reasoning model's steps by their titles while it thinks
 * ("Checking the yield math", "Weighing the rotation order"). OpenAI's and
 * Gemini's summaries open every part with a bold title line, so the app finds
 * the titles in the text. Claude's summary has none: it is plain first-person
 * paragraphs, one per step (probed 2026-12-10 on Sonnet 5.5 and Opus 5.5
 * through Respan). This stage gives each paragraph the same `**Title**` line,
 * written by gpt-4o-mini, so Claude's steps read like the others' and the app
 * needs no Claude-specific parsing.
 *
 * WHERE
 * -----
 * On the chat-completions stream that carries Claude's summary, before the PII
 * restorer and the rewriter. That stream is MessagesToChatSse's output on the
 * direct routes (Anthropic, Respan), or OpenRouter's own stream for a Claude
 * model, which already carries the summary as `delta.reasoning`. Every Claude
 * request with a web search is served by OpenRouter
 * (`web_search_requires_openrouter` in server.mjs), so without the second the
 * web app's step list loses its titles whenever search is on. So:
 *  - the title model sees the paragraph exactly as Claude wrote it, PII
 *    placeholders and all, never the restored surfaces;
 *  - the restorer then restores a placeholder the title repeated;
 *  - the output counter never sees a title: it bills an aborted stream from
 *    the deltas Claude generated (server.mjs feeds it those, ahead of here),
 *    and a title is ours, not Claude's.
 * Only requests that ask for it (REASONING_TITLES_HEADER, sent by the web app)
 * get titles; an API caller gets Claude's text unchanged.
 *
 * HOW
 * ---
 * A paragraph is held until it ends (a blank line, or the end of the thinking)
 * or reaches TITLE_EARLY_CHARS, then goes out behind its title; the rest of a
 * long paragraph streams live. Everything after a held paragraph waits behind
 * it, so the client's order is Claude's order. A title that does not come
 * back within TITLE_TIMEOUT_MS, or any failure, falls back to the opening
 * words of the paragraph (fallbackTitle): the step list always shows
 * something. After one failure the rest of the response uses the fallback
 * without asking, and a worker-wide breaker stops asking for a minute after
 * BREAKER_THRESHOLD failures in a row, so an OpenAI outage costs each reply at
 * most one timeout.
 *
 * PayPerQ pays for the title calls (the enclave's own OpenRouter key, never
 * the caller's credit). They are bounded per response (MAX_TITLED_PARAGRAPHS,
 * TITLE_INPUT_CHARS, TITLE_MAX_TOKENS), and each one rides on a paid Claude
 * request whose reasoning costs far more than its title.
 */
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

import { claudeReasoningDelta } from './anthropic.mjs';

/** The request header that asks for titles. Value `1` (or `true`). */
export const REASONING_TITLES_HEADER = 'x-ppq-reasoning-titles';

/** The model that writes the titles. The same one that writes conversation titles. */
export const REASONING_TITLE_MODEL = 'openai/gpt-4o-mini';

/** Output ceiling for one title. Six words fit in well under this. */
export const TITLE_MAX_TOKENS = 20;

/** How long a held paragraph waits for its title before it goes out with the fallback */
export const TITLE_TIMEOUT_MS = 2000;

/** A paragraph this long is titled from what has arrived, and the rest streams live */
export const TITLE_EARLY_CHARS = 600;

/** The most of one paragraph the title model is sent */
export const TITLE_INPUT_CHARS = 1200;

/** Paragraphs per response titled by the model; later ones get the fallback */
export const MAX_TITLED_PARAGRAPHS = 24;

/** Longest model title kept. The web app reads a title of up to 120 characters */
export const MAX_TITLE_CHARS = 80;

/** Longest fallback title, before its ellipsis */
export const FALLBACK_TITLE_CHARS = 60;

/** Failures in a row that open the breaker, and how long it then stays open */
export const BREAKER_THRESHOLD = 3;
export const BREAKER_COOL_OFF_MS = 60_000;

/** The title model's answer is a few dozen bytes; anything past this is not a title */
const MAX_TITLE_RESPONSE_BYTES = 64 * 1024;

const ELLIPSIS = '…';

export const TITLE_SYSTEM_PROMPT =
  "You name one step of an AI assistant's reasoning for a progress list. " +
  'Reply with only a title of 2 to 6 words that says what the step does, ' +
  'starting with a verb ending in -ing, for example "Checking the yield math". ' +
  'Write it in the language of the step. Sentence case, no quotes, no markdown, no final punctuation.';

/** Same reading as the title intent: trimmed, case-insensitive, first value */
export function wantsReasoningTitles(headers) {
  const raw = headers?.[REASONING_TITLES_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'true';
}

/**
 * Whether a model id OpenRouter serves is a Claude model, whose stream carries
 * Claude's summary as `delta.reasoning`. A variant suffix (`:online`) is the
 * same model
 */
export function isOpenRouterClaudeModel(model) {
  return typeof model === 'string' && /^anthropic\/claude-/i.test(model);
}

/** Cut `text` to at most `max` characters, at a word boundary when there is one */
function cutAtWord(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const space = head.lastIndexOf(' ');
  // No space in the second half (one long word, or a language written without
  // spaces): a hard cut reads better than a two-word title
  const cut = space >= max / 2 ? head.slice(0, space) : head;
  return cut.replace(/[\s,;:.!?—–-]+$/u, '') + ELLIPSIS;
}

/**
 * The title line's text, safe for the web app's parser: one line, no `*`
 * (which would close the bold early), no markdown markers around it
 */
function plainLine(text) {
  return String(text)
    .replace(/[*_`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The opening of a paragraph, as its title when the model gave none: its first
 * clause, or its first FALLBACK_TITLE_CHARS characters at a word boundary.
 * "I'm working through the split: with C as…" → "I'm working through the split"
 */
export function fallbackTitle(paragraph) {
  const text = plainLine(String(paragraph).replace(/^\s*(?:[>-]\s*)+/, ''));
  if (text === '') return 'Thinking';
  const clause = /^(.+?)[.!?:;](?:\s|$)/u.exec(text);
  const first = clause && clause[1].length >= 3 ? clause[1] : text;
  return cutAtWord(first, FALLBACK_TITLE_CHARS);
}

/** The model's answer → a title, or null when it is not usable */
export function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const firstLine = raw.trim().split('\n')[0] ?? '';
  let title = plainLine(firstLine)
    .replace(/^(?:title\s*:\s*)/i, '')
    .replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/gu, '')
    .replace(/[.。!！?？:：;；,，]+$/u, '')
    .trim();
  if (title === '') return null;
  title = cutAtWord(title, MAX_TITLE_CHARS);
  return title;
}

/** The OpenRouter chat body for one title */
export function buildTitleRequest(paragraph) {
  return {
    model: REASONING_TITLE_MODEL,
    messages: [
      { role: 'system', content: TITLE_SYSTEM_PROMPT },
      { role: 'user', content: String(paragraph).slice(0, TITLE_INPUT_CHARS) },
    ],
    max_tokens: TITLE_MAX_TOKENS,
    temperature: 0.2,
    stream: false,
    // Never less private than the Claude request it titles: only endpoints
    // that retain nothing (gpt-4o-mini has them on OpenAI and Azure).
    provider: { zdr: true },
  };
}

/** The title out of an OpenRouter chat answer, or null */
export function titleFromResponse(json) {
  return cleanTitle(json?.choices?.[0]?.message?.content);
}

/**
 * A worker-wide breaker over the title model: closed until BREAKER_THRESHOLD
 * failures in a row, then open (no calls) for BREAKER_COOL_OFF_MS.
 */
export function createTitleBreaker({ threshold = BREAKER_THRESHOLD, coolOffMs = BREAKER_COOL_OFF_MS, now = Date.now } = {}) {
  let failures = 0;
  let openUntil = 0;
  return {
    allows() {
      return now() >= openUntil;
    },
    success() {
      failures = 0;
    },
    failure() {
      failures += 1;
      if (failures >= threshold) {
        openUntil = now() + coolOffMs;
        failures = 0;
      }
    },
  };
}

/**
 * `requestTitle(paragraph) → Promise<string|null>` over the enclave's
 * OpenRouter tunnel. Rejects on any transport failure, a non-2xx, a body that
 * is not a chat answer, or the deadline.
 */
export function createOpenRouterTitler({ port, host, key, timeoutMs = TITLE_TIMEOUT_MS, request = https.request }) {
  return (paragraph) =>
    new Promise((resolve, reject) => {
      if (!port || !key) {
        reject(new Error('no openrouter tunnel or key'));
        return;
      }
      const bodyStr = JSON.stringify(buildTitleRequest(paragraph));
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const req = request(
        {
          host: '127.0.0.1',
          port,
          servername: host,
          method: 'POST',
          path: '/api/v1/chat/completions',
          headers: {
            host,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(bodyStr),
            authorization: `Bearer ${key}`,
            'http-referer': 'https://ppq.ai/',
            'x-title': 'PPQ.AI',
          },
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > MAX_TITLE_RESPONSE_BYTES) {
              req.destroy(new Error('title response over the size cap'));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
              done(reject, new Error(`title upstream status ${res.statusCode}`));
              return;
            }
            try {
              done(resolve, titleFromResponse(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
            } catch {
              done(reject, new Error('title upstream body was not JSON'));
            }
          });
          res.on('error', (e) => done(reject, e));
        },
      );
      const timer = setTimeout(() => req.destroy(new Error('title deadline')), timeoutMs);
      req.on('error', (e) => done(reject, e));
      req.end(bodyStr);
    });
}

/** A paragraph that already opens with a bold title line keeps it */
const OWN_TITLE = /^\*\*[^*\n]{1,120}\*\*[ \t]*\n/;

/** The delta keys of a frame that carries reasoning and nothing else */
const REASONING_KEYS = new Set(['reasoning', 'reasoning_details']);

/**
 * Whether a delta member says nothing beside the reasoning. OpenRouter puts
 * `role` and an empty `content` on every frame of a Claude stream, the
 * reasoning-only ones included (probed 2026-12-14 on Claude Sonnet 5.5 with a
 * web search). MessagesToChatSse sends neither
 */
function saysNothingElse(key, value) {
  if (REASONING_KEYS.has(key) || key === 'role') return true;
  return key === 'content' && (value === '' || value === null);
}

/** A frame of SSE comment lines only, such as OpenRouter's `: OPENROUTER PROCESSING` keepalive */
function isCommentFrame(frame) {
  const lines = frame.split('\n').filter((l) => l !== '');
  return lines.length > 0 && lines.every((l) => l.startsWith(':'));
}

/**
 * The stage. `push(bytes)` takes a chat-completions stream carrying Claude's
 * reasoning (MessagesToChatSse output, or OpenRouter's stream for a Claude
 * model); `emit(bytes)` is
 * called with the same frames, in the same order, with titled reasoning in
 * place of the plain one. `finish()` resolves once everything is out;
 * `abort()` puts everything out now, with fallback titles.
 */
export class ReasoningTitleStage {
  constructor({
    requestTitle,
    emit,
    breaker,
    onTitle = () => {},
    timeoutMs = TITLE_TIMEOUT_MS,
    maxTitled = MAX_TITLED_PARAGRAPHS,
  }) {
    this.requestTitle = requestTitle;
    this.emit = emit;
    this.breaker = breaker;
    this.onTitle = onTitle;
    this.timeoutMs = timeoutMs;
    this.maxTitled = maxTitled;
    this.decoder = new StringDecoder('utf8');
    this.lineBuf = '';
    // The paragraph being collected: its text so far, whether its title has
    // already gone out (a long paragraph streams its rest live), and the
    // frame envelope its reasoning goes out in.
    this.para = '';
    this.titled = false;
    this.template = null;
    // What is waiting to go out, in order: raw frames and held paragraphs.
    this.queue = [];
    this.waitingOn = null;
    this.modelCalls = 0;
    this.failedThisResponse = false;
    this.finished = false;
    // Set by abort(): from then on frames pass straight through, untitled.
    // They still have to reach the stages behind this one — the extractor
    // reads the usage frame there, which a client that hung up still settles.
    this.bypass = false;
    this.drained = null;
  }

  push(buf) {
    if (this.bypass || this.finished) {
      const text = this.lineBuf + this.decoder.write(buf);
      this.lineBuf = '';
      if (text !== '') this.emit(Buffer.from(text, 'utf8'));
      return;
    }
    this.lineBuf += this.decoder.write(buf);
    let idx;
    while ((idx = this.lineBuf.indexOf('\n\n')) !== -1) {
      const frame = this.lineBuf.slice(0, idx + 2);
      this.lineBuf = this.lineBuf.slice(idx + 2);
      this._onFrame(frame);
    }
  }

  /** Resolves once every held paragraph and frame is out */
  finish() {
    if (!this.finished) {
      this.finished = true;
      const rest = this.lineBuf + this.decoder.end();
      this.lineBuf = '';
      this._closeParagraph();
      if (rest !== '') this._enqueue({ text: rest });
    }
    this._drain();
    if (this.queue.length === 0) return Promise.resolve();
    if (!this.drained) {
      this.drained = {};
      this.drained.promise = new Promise((resolve) => {
        this.drained.resolve = resolve;
      });
    }
    return this.drained.promise;
  }

  /**
   * Everything out now: a paragraph still waiting for its title gets the
   * fallback, and later frames pass straight through (the client left, or the
   * upstream failed: nobody should wait on a title). `last`, the translator's
   * final bytes when it failed (its error frame, and any reasoning that came
   * with it), goes through first, its paragraphs behind fallback titles.
   */
  abort(last) {
    if (this.bypass) {
      if (last?.length) this.push(last);
      return;
    }
    // Nothing more is asked of the title model
    this.failedThisResponse = true;
    if (last?.length) this.push(last);
    this.bypass = true;
    this._closeParagraph();
    for (const item of this.queue) {
      if (item.title === undefined && item.para !== undefined) {
        item.title = null;
        this.onTitle('fallback');
      }
    }
    this._drain();
    const rest = this.lineBuf;
    this.lineBuf = '';
    if (rest !== '') this.emit(Buffer.from(rest, 'utf8'));
  }

  /**
   * The reasoning text of a frame that carries only reasoning, with its
   * envelope; else null. The frame goes out rebuilt (`_frame`) with the text
   * only: a `signature` OpenRouter put in its `reasoning_details` is not kept,
   * as the direct routes never relay one. Only a caller that asked for titles
   * gets rebuilt frames: the web app, which never sends reasoning back. A frame
   * whose reasoning is empty is left as it is: it may be the one that carries
   * a block's signature
   */
  _reasoningOf(frame) {
    if (!frame.includes('"reasoning"')) return null;
    const line = frame.trim();
    if (!line.startsWith('data: ')) return null;
    let parsed;
    try {
      parsed = JSON.parse(line.slice(6));
    } catch {
      return null;
    }
    const choice = Array.isArray(parsed?.choices) && parsed.choices.length === 1 ? parsed.choices[0] : null;
    const delta = choice?.delta;
    if (!delta || typeof delta.reasoning !== 'string' || delta.reasoning === '' || choice.finish_reason) return null;
    if (!Object.entries(delta).every(([k, v]) => saysNothingElse(k, v))) return null;
    if (parsed.usage !== undefined) return null;
    const detailIndex = Number.isInteger(delta.reasoning_details?.[0]?.index) ? delta.reasoning_details[0].index : 0;
    const { choices: _choices, ...envelope } = parsed;
    return { text: delta.reasoning, template: { envelope, detailIndex } };
  }

  _onFrame(frame) {
    if (isCommentFrame(frame)) {
      // A keepalive says nothing about the thinking: it goes out in its place
      // in the queue and the paragraph in hand stays open
      this._enqueue({ text: frame });
      return;
    }
    const reasoning = this._reasoningOf(frame);
    if (!reasoning) {
      // Anything else (the answer, a tool call, the usage frame, an error,
      // [DONE]) ends the thinking: the paragraph in hand closes first.
      this._closeParagraph();
      this._enqueue({ text: frame });
      return;
    }
    // A later thinking block has its own `reasoning_details` index: what the
    // last block left unfinished goes out under that block's index first
    if (this.template && this.template.detailIndex !== reasoning.template.detailIndex) this._closeParagraph();
    this.template = reasoning.template;
    this.para += reasoning.text;
    this._scan();
  }

  /** Splits what has arrived into paragraphs and puts out what is ready */
  _scan() {
    for (;;) {
      const end = this.para.indexOf('\n\n');
      if (!this.titled) {
        if (end !== -1) {
          const text = this.para.slice(0, end + 2);
          this.para = this.para.slice(end + 2);
          this._enqueueParagraph(text);
          continue;
        }
        if (this.para.trim().length >= TITLE_EARLY_CHARS) {
          // A long paragraph: titled from its opening, the rest streams live.
          // A trailing newline stays back, as below: it may be half of the
          // blank line that ends the paragraph
          const keep = this.para.endsWith('\n') ? 1 : 0;
          this._enqueueParagraph(this.para.slice(0, this.para.length - keep));
          this.para = this.para.slice(this.para.length - keep);
          this.titled = true;
        }
        return;
      }
      if (end !== -1) {
        this._enqueueReasoning(this.para.slice(0, end + 2));
        this.para = this.para.slice(end + 2);
        this.titled = false;
        continue;
      }
      // Mid-paragraph, title already out: pass it on, keeping a trailing
      // newline back in case it is half of the blank line that ends it
      const keep = this.para.endsWith('\n') ? 1 : 0;
      if (this.para.length > keep) {
        this._enqueueReasoning(this.para.slice(0, this.para.length - keep));
        this.para = this.para.slice(this.para.length - keep);
      }
      return;
    }
  }

  /** The thinking ended: what is held goes out (titled, unless its title is already out) */
  _closeParagraph() {
    if (this.para !== '') {
      if (this.titled) this._enqueueReasoning(this.para);
      else this._enqueueParagraph(this.para);
    }
    this.para = '';
    this.titled = false;
  }

  _enqueueReasoning(text) {
    if (text === '' || !this.template) return;
    this._enqueue({ text: this._frame(text) });
  }

  /** A paragraph that goes out behind its title */
  _enqueueParagraph(text) {
    // Leading blank lines belong to the separator before it, not the title
    const lead = /^\s*/.exec(text)[0];
    const body = text.slice(lead.length);
    if (body.trim() === '' || OWN_TITLE.test(body)) {
      this._enqueueReasoning(text);
      return;
    }
    const item = { para: body, lead, template: this.template, title: undefined };
    if (this.bypass || this.failedThisResponse || this.modelCalls >= this.maxTitled || !this.breaker.allows()) {
      item.title = null;
      this.onTitle('fallback');
    } else {
      this.modelCalls += 1;
      item.ready = this._askTitle(body).then((title) => {
        // abort() may already have sent the fallback; a late answer changes nothing
        if (item.title !== undefined) return;
        item.title = title;
        this.onTitle(title === null ? 'fallback' : 'model');
      });
    }
    this._enqueue(item);
  }

  /**
   * The model's title, or null (and the failure noted) on anything else. Feeds
   * the breaker only: the caller counts the title the paragraph goes out with
   */
  _askTitle(paragraph) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('title deadline')), this.timeoutMs);
    });
    return Promise.race([Promise.resolve().then(() => this.requestTitle(paragraph)), deadline])
      .then((title) => {
        const clean = cleanTitle(title);
        if (clean === null) throw new Error('no usable title');
        this.breaker.success();
        return clean;
      })
      .catch(() => {
        // One failure per response toward the worker-wide breaker: the
        // paragraphs already in flight when the first one failed are the same
        // outage, not more evidence of it
        if (!this.failedThisResponse) this.breaker.failure();
        this.failedThisResponse = true;
        return null;
      })
      .finally(() => clearTimeout(timer));
  }

  _frame(text, template = this.template) {
    return (
      'data: ' +
      JSON.stringify({
        ...template.envelope,
        choices: [{ index: 0, delta: claudeReasoningDelta(text, template.detailIndex), finish_reason: null }],
      }) +
      '\n\n'
    );
  }

  _enqueue(item) {
    this.queue.push(item);
    this._drain();
  }

  /** Puts out everything at the head of the queue that is ready, in order */
  _drain() {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (head.para !== undefined) {
        if (head.title === undefined) {
          if (this.waitingOn !== head) {
            this.waitingOn = head;
            head.ready.then(() => this._drain());
          }
          return;
        }
        this.queue.shift();
        const title = head.title ?? fallbackTitle(head.para);
        this.emit(Buffer.from(this._frame(`${head.lead}**${title}**\n\n${head.para}`, head.template), 'utf8'));
        continue;
      }
      this.queue.shift();
      this.emit(Buffer.from(head.text, 'utf8'));
    }
    this.waitingOn = null;
    if (this.drained) {
      const { resolve } = this.drained;
      this.drained = null;
      resolve();
    }
  }
}
