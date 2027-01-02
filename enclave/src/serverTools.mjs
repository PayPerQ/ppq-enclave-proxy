/**
 * The OpenRouter server tools a request may carry. Any other `openrouter:*`
 * tool, and Anthropic's `advisor_*` tool, is removed before an upstream is chosen.
 */
const ALLOWED_OPENROUTER_TOOLS = new Set([
  'openrouter:web_search',
  'openrouter:web_fetch',
  'openrouter:datetime',
  'openrouter:tool_search',
  'openrouter:apply_patch',
]);

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isUnsupportedServerTool(tool) {
  if (!isRecord(tool) || typeof tool.type !== 'string') return false;
  const type = tool.type.trim().toLowerCase();
  return type.startsWith('advisor_') || (type.startsWith('openrouter:') && !ALLOWED_OPENROUTER_TOOLS.has(type));
}

/** `tools` without the unsupported ones, a Responses namespace's own `tools` included. */
function supportedTools(tools, removed) {
  return tools.flatMap((t) => {
    if (isUnsupportedServerTool(t)) {
      removed.push(t);
      return [];
    }
    if (!Array.isArray(t?.tools)) return [t];
    const before = removed.length;
    const inner = supportedTools(t.tools, removed);
    if (removed.length === before) return [t];
    return inner.length > 0 ? [{ ...t, tools: inner }] : [];
  });
}

/** A message, or a Responses input item, without the unsupported tools it adds. */
function supportedItem(item, removed) {
  const before = removed.length;
  if (Array.isArray(item?.tools)) {
    const tools = supportedTools(item.tools, removed);
    return [removed.length === before ? item : { ...item, tools }];
  }
  if (!Array.isArray(item?.content)) return [item];
  const content = item.content.filter((b) => {
    const gone = b?.type === 'tool_addition' && isUnsupportedServerTool(b.tool);
    if (gone) removed.push(b.tool);
    return !gone;
  });
  if (removed.length === before) return [item];
  return content.length > 0 ? [{ ...item, content }] : [];
}

/** Drops a `tool_choice` that names an unsupported tool: upstreams answer that with a 400. */
function repairToolChoice(body, removed) {
  const choice = body.tool_choice;
  if (!isRecord(choice)) return;
  const names = new Set(removed.map((t) => t.name).filter((n) => typeof n === 'string'));
  const gone = (c) => isUnsupportedServerTool(c) || names.has(c?.name) || names.has(c?.function?.name);
  if (gone(choice)) {
    delete body.tool_choice;
  } else if (Array.isArray(choice.tools)) {
    const tools = choice.tools.filter((t) => !gone(t));
    if (tools.length === 0) delete body.tool_choice;
    else if (tools.length < choice.tools.length) body.tool_choice = { ...choice, tools };
  }
}

/** Removes unsupported server tools, in any dialect's body. Returns how many were removed. */
export function stripUnsupportedServerTools(body) {
  if (!isRecord(body)) return 0;
  const removed = [];
  if (Array.isArray(body.tools)) {
    const tools = supportedTools(body.tools, removed);
    if (removed.length > 0) body.tools = tools;
    if (removed.length > 0 && tools.length === 0) {
      delete body.tools;
      delete body.tool_choice;
    }
  }
  for (const key of ['messages', 'input']) {
    if (!Array.isArray(body[key])) continue;
    const before = removed.length;
    const items = body[key].flatMap((m) => supportedItem(m, removed));
    if (removed.length > before) body[key] = items;
  }
  repairToolChoice(body, removed);
  return removed.length;
}

/** True when `context_management` asks for compaction, which OpenRouter serves. */
export function requestsCompaction(body) {
  const edits = body?.context_management?.edits;
  return Array.isArray(edits) && edits.some((e) => typeof e?.type === 'string' && e.type.startsWith('compact'));
}
