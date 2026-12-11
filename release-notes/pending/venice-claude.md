---
heading: Claude models can be served by Venice on its chat wire, ahead of Respan, when horse-power offers the candidate
backend: Backend counterpart: PayPerQ/horse-power#1571.
privacy: changes
---
- A new direct provider, `venice-claude`: `anthropic/*` models on `api.venice.ai/api/v1/chat/completions`, with the Venice tunnel and key the enclave already holds. **This adds a recipient for those requests**: Venice, which forwards them to Anthropic, would not otherwise see them. It is tried only when horse-power lists the candidate; Respan, Anthropic and OpenRouter stay behind it.
- Bindings: the `anthropic/` family may reach `api.venice.ai` as provider `venice-claude` only, and only under a `claude-*` wire id. The uncensored `venice` provider cannot serve an `anthropic/*` request.
- `/v1/chat/completions`: `cache_control` marks and signed `reasoning_details` entries (`anthropic-claude-v1`) are forwarded; any other reasoning echo is dropped. A request with no reasoning asked for is sent with `reasoning: { enabled: false }`. Venice's own system prompt is off and `user` is not forwarded.
- `/v1/messages`: the body is translated to the chat wire with `cache_control` kept on system, user, tool-result and tool-definition blocks, signed `thinking` blocks sent as `reasoning_details`, and `thinking` / `output_config.effort` sent as `reasoning_effort`. The answer's thinking comes back as `thinking` blocks with their signatures, and cache reads and writes are reported in `usage`.
- A request this wire cannot carry unchanged skips the candidate and is served by the next one: a forced `tool_choice`, `parallel_tool_calls: false`, `n` above 1, `response_format: json_object`, sampling penalties, `seed`, `logprobs`, a trailing assistant message, `safeguards`, `output_config.format`, a `context_management` edit other than keeping all thinking, `provider.zdr`, `data_collection: "deny"`, web search, and a `provider` pin on another provider.
- The upstream's model id is rewritten to the public slug on the `model` key only, so the same string inside generated text is left alone.
