/**
 * Conversation-title requests (`x-ppq-intent: title`, chat completions only).
 *
 * A title request is rebuilt from an allow-list before anything else reads it:
 * the model as named, the text of the messages, an output limit, and `stream`.
 * Every other member the caller sent is discarded, so nothing a caller adds to
 * the body can reach the upstream. horse-power #1492.
 */

export const INTENT_HEADER = 'x-ppq-intent';
export const TITLE_INTENT = 'title';

/** Output ceiling for a title; hp refuses a larger request, this bounds it regardless. */
export const TITLE_MAX_OUTPUT_TOKENS = 32;

const TITLE_ROLES = new Set(['system', 'user', 'assistant']);

/** Same reading as hp's titleIntent.ts: trimmed, case-insensitive, first value. */
export function hasTitleIntent(headers) {
  const raw = headers?.[INTENT_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim().toLowerCase() === TITLE_INTENT;
}

/** The text of one message's content, or '' when it carries none. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string' && part.text !== '')
    .map((part) => part.text)
    .join('\n');
}

/**
 * The body a title request is served as. Returns a NEW object; null when the
 * request has no model or no message text, which the caller answers with 400.
 *
 * @param {unknown} payload the parsed client body
 * @returns {{model: unknown, messages: {role: string, content: string}[], max_tokens: number, stream?: true} | null}
 */
export function rebuildTitlePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.model === undefined || payload.model === null) return null;
  const messages = [];
  for (const m of Array.isArray(payload.messages) ? payload.messages : []) {
    if (!m || typeof m !== 'object' || !TITLE_ROLES.has(m.role)) continue;
    const content = textOf(m.content);
    if (content) messages.push({ role: m.role, content });
  }
  if (messages.length === 0) return null;
  const requested = payload.max_tokens;
  const maxTokens =
    Number.isInteger(requested) && requested > 0
      ? Math.min(requested, TITLE_MAX_OUTPUT_TOKENS)
      : TITLE_MAX_OUTPUT_TOKENS;
  return {
    model: payload.model,
    messages,
    max_tokens: maxTokens,
    ...(payload.stream === true ? { stream: true } : {}),
  };
}
