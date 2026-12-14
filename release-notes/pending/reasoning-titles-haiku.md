---
heading: Claude's reasoning titles are written by Claude Haiku 5.5 instead of gpt-4o-mini
backend: Backend counterpart: PayPerQ/horse-power#1587.
privacy: changes
---
- For a caller that sends `x-ppq-reasoning-titles: 1`, each paragraph of Claude's reasoning summary is now sent to `anthropic/claude-haiku-5.5` for its title, in place of `openai/gpt-4o-mini`, on every route that titles it (anthropic, respan and OpenRouter). **This changes the recipient**: OpenAI no longer receives those paragraphs. What is sent is unchanged (one paragraph, up to 1,200 characters, PII placeholders not restored, over OpenRouter on PayPerQ's key with `provider: { zdr: true }`), and OpenRouter serves Haiku 5.5 with zero data retention only on Google Vertex and Amazon Bedrock. Without the header, nothing is sent.
- The title request asks for no thinking (`reasoning: { enabled: false }`) and no longer sends `temperature`, which Haiku 5.5 rejects.
