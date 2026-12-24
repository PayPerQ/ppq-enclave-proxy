---
heading: a replayed thinking block Anthropic's own API cannot read is dropped by it instead of refused
backend: Backend counterpart: PayPerQ/horse-power#1746.
privacy: no change
---
- On `/v1/messages`, a request whose history replays a `thinking` or `redacted_thinking` block is sent to the Anthropic first-party route with `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` and the `thinking-binding-controls-2026-08-01` beta added to the caller's own `anthropic-beta` values. Anthropic answers 400 to a block that an earlier turn on another route produced; with the field it leaves that block out and answers, so the conversation is served there instead of falling to OpenRouter on every turn. The answer then carries Anthropic's `input_transformations` list naming what was left out.
- Only when `thinking.type` is `adaptive` or `enabled` (the field is refused under the others), and never over a `block_binding` the caller set. Requests that replay no thinking, and every other route including Respan, are sent as before.
- `/v1/messages/count_tokens` does the same, so such a history is counted instead of refused.
