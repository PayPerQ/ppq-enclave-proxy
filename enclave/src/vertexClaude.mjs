/**
 * Claude models on Google Vertex AI's Anthropic publisher endpoint
 * (horse-power #1758), provider `vertex-claude`.
 *
 * The wire is Anthropic's Messages API with four differences (probed
 * 2026-12-29 on the global endpoint):
 *  - the model is named in the URL, and `model` in the body is a 400;
 *  - `anthropic_version` is a body member, and required there;
 *  - the verb follows the `stream` flag: `:streamRawPredict` answers
 *    Anthropic's SSE, `:rawPredict` one JSON message (`:rawPredict` with
 *    `stream: true` answers another event grammar);
 *  - the credential is the minted Google token, as a Bearer.
 * The answer, its usage object and model-level errors are Anthropic's own.
 */

export const VERTEX_CLAUDE_PROVIDER = 'vertex-claude';

/** The only value the endpoint takes. */
export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';

/**
 * hp names the non-streaming path of one model on the global endpoint. The
 * project is hp's to name (as on the `vertex` row); location, publisher and
 * verb are fixed here.
 */
const PATH_RE =
  /^(\/v1\/projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/global\/publishers\/anthropic\/models\/)([a-z0-9][a-z0-9.@-]*):rawPredict$/;

/**
 * The request path for a candidate, or null when the candidate's path is not
 * the shape above or names another model than `upstream_model`.
 */
export function vertexClaudePath(candidate, stream) {
  const path = candidate?.path;
  const model = candidate?.upstream_model;
  if (typeof path !== 'string' || typeof model !== 'string') return null;
  const m = PATH_RE.exec(path);
  if (!m || m[2] !== model) return null;
  return `${m[1]}${m[2]}:${stream ? 'streamRawPredict' : 'rawPredict'}`;
}

/**
 * A Messages body in the endpoint's form: no `model`, and the enclave's
 * `anthropic_version`, whatever the body carried under that name. Returns a
 * new object.
 */
export function toVertexClaudeBody(body) {
  const { model: _model, anthropic_version: _version, ...rest } = body;
  return { anthropic_version: VERTEX_ANTHROPIC_VERSION, ...rest };
}

/**
 * `anthropic-beta` values the endpoint takes in the header (probed one at a
 * time, 2026-12-29). Any other value is answered 400 for the whole request,
 * so a request naming one is not sent here. hp may send a newer list on the
 * candidate (`anthropic_betas`).
 */
export const VERTEX_CLAUDE_BETAS = Object.freeze([
  'advanced-tool-use-2025-11-20',
  'claude-code-20250219',
  'code-execution-2025-08-25',
  'compact-2026-01-12',
  'compact-2026-09-04',
  'computer-use-2025-11-24',
  'context-1m-2025-08-07',
  'context-management-2025-06-27',
  'dangerous-tool-use-2026-09-03',
  'effort-2025-11-24',
  'extended-cache-ttl-2025-04-11',
  'files-api-2025-04-14',
  'fine-grained-tool-streaming-2025-05-14',
  'inline-tools-2026-09-15',
  'interleaved-thinking-2025-05-14',
  'max-tokens-3-5-sonnet-2024-07-15',
  'mid-conversation-tool-changes-2026-07-01',
  'model-context-window-exceeded-2025-08-26',
  'oauth-2025-04-20',
  'output-128k-2025-02-19',
  'pdfs-2024-09-25',
  'per-turn-control-2026-07-01',
  'prompt-caching-2024-07-31',
  'prompt-caching-scope-2026-01-05',
  'redact-thinking-2026-02-12',
  'structured-outputs-2025-11-13',
  'task-budgets-2026-03-13',
  'thinking-binding-controls-2026-08-01',
  'thinking-display-updates-2026-08-18',
  'thinking-token-count-2026-05-13',
  'token-counting-2024-11-01',
  'token-efficient-tools-2025-02-19',
  'tool-examples-2025-10-29',
  'tool-search-tool-2025-10-19',
  'web-search-2025-03-05',
]);

const MAX_BETAS = 128;
const BETA_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** hp's list when it is a well-formed one, else the list above. */
function acceptedBetas(candidate) {
  const list = candidate?.anthropic_betas;
  if (Array.isArray(list) && list.length > 0 && list.length <= MAX_BETAS && list.every((b) => typeof b === 'string' && BETA_RE.test(b))) {
    return list;
  }
  return VERTEX_CLAUDE_BETAS;
}

/**
 * The first value of an `anthropic-beta` header the endpoint does not take,
 * or undefined when every value is accepted (or there is no header). A value
 * that is not shaped like a beta name is reported as `malformed`, never as
 * the caller's text.
 */
export function unsupportedVertexBeta(header, candidate) {
  if (typeof header !== 'string') return undefined;
  const accepted = acceptedBetas(candidate);
  for (const raw of header.split(',')) {
    const beta = raw.trim();
    if (beta && !accepted.includes(beta)) return BETA_RE.test(beta) ? beta : 'malformed';
  }
  return undefined;
}
