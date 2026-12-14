---
heading: Claude turns served by OpenRouter get reasoning titles too, so a web search no longer drops them
backend: none
privacy: changes
---
- A caller that sends `x-ppq-reasoning-titles: 1` now gets Claude's reasoning titled when OpenRouter serves the turn (`anthropic/claude-*`), not only on the anthropic and respan routes. OpenRouter serves every Claude turn with a web search, so the web app's step list lost its titles whenever search was on. **This extends an existing recipient to those turns**: each paragraph of the summary OpenRouter relays, up to 1,200 characters and with PII placeholders not restored, is sent to `openai/gpt-4o-mini` over OpenRouter on PayPerQ's key, with `provider: { zdr: true }`. Not the prompt, not the answer. Without the header, or with reasoning opted out, nothing is sent.
- Only frames OpenRouter says a Claude model served are read: when OpenRouter falls back to another model, its reasoning is never sent to the title model and goes out as it came.
- Titles go into `delta.reasoning` only. `reasoning_details` go out as they came, on these turns and on the direct routes alike: Claude's own text, and on OpenRouter its signature, so a replay still sends what Claude signed. Frames with anything else in them (the answer, citations, keepalives, the usage frame) pass through as they came, and titles are never billed to the caller.
- The stage now reads every SSE line ending (CRLF and CR, not only LF) and a `data:` line without its space, puts every title on a line of its own after a blank one (where the web app reads titles), and lets a frame that never ends pass through untitled past 1,000,000 characters instead of holding it.
