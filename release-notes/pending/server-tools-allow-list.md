---
heading: only listed OpenRouter server tools are forwarded, and compaction is served through OpenRouter
backend: none
privacy: changes
---
- **OpenRouter's server tools are an allow-list**: `openrouter:web_search`, `openrouter:web_fetch`, `openrouter:datetime`, `openrouter:tool_search` and `openrouter:apply_patch`. Any other `openrouter:*` tool, and Anthropic's `advisor_*` tool, is dropped before the request leaves, on chat completions, Messages and Responses, with a `tool_choice` that named it. Function and custom tools are unchanged.
- **A `/v1/messages` request that asks for compaction** (`context_management` with a `compact_*` edit) goes to OpenRouter instead of to Anthropic or Respan directly. OpenRouter is a recipient of those requests. Other context edits are unchanged.
