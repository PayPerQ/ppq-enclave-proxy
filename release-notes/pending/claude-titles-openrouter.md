---
heading: Claude turns served by OpenRouter get reasoning titles too, so a web search no longer drops them
backend: none
privacy: changes
---
- A caller that sends `x-ppq-reasoning-titles: 1` now gets Claude's reasoning titled when OpenRouter serves the turn (`anthropic/claude-*`), not only on the anthropic and respan routes. OpenRouter serves every Claude turn with a web search, so the web app's step list lost its titles whenever search was on. **This extends an existing recipient to those turns**: each paragraph of the summary OpenRouter relays, up to 1,200 characters and with PII placeholders not restored, is sent to `openai/gpt-4o-mini` over OpenRouter on PayPerQ's key, with `provider: { zdr: true }`. Not the prompt, not the answer. Without the header, or with reasoning opted out, nothing is sent.
- On those turns the titled reasoning frames carry the text only: a `signature` OpenRouter put in `reasoning_details` is not kept, as on the direct routes. Frames with anything else in them (the answer, citations, keepalives, the usage frame) pass through as they came, and titles are never billed to the caller.
