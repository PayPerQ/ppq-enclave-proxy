---
heading: Claude turns on the direct routes relay the reasoning summary, titled by a second model for callers that ask
backend: Backend counterpart: PayPerQ/horse-power#1565.
privacy: changes
---
- Claude turns on the anthropic and respan routes ask for `thinking.display: "summarized"` on adaptive-thinking models and relay the summary as `reasoning` and `reasoning_details` (`anthropic-claude-v1`), the shape OpenRouter sends. A caller that opts out (`include_reasoning: false`, `reasoning.exclude`) gets none, and signatures are never relayed.
- A caller that sends `x-ppq-reasoning-titles: 1` (the web app, for Claude models) gets each paragraph of that summary behind a `**Title**` line. **This adds a recipient for that reasoning**: each paragraph, up to 1,200 characters and with PII placeholders not restored, is sent to `openai/gpt-4o-mini` over OpenRouter on PayPerQ's key, with `provider: { zdr: true }`. Not the prompt, not the answer. Without the header nothing is sent.
- A title that fails or does not come within 2 s is the paragraph's opening words. Titles are never billed to the caller. `/health` counts them as `reasoning_titles` (`model` / `fallback`); counts only.
