---
heading: free-model requests drop fallback routing and upstream-run tools
backend: Backend counterpart: PayPerQ/horse-power#1608.
privacy: changes
---
- On a free-model request (`ppq/free`, `openrouter/free`), `models`, `fallbacks` and `route` are dropped before the request leaves, on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`. The request is served by the free alias only.
- The same requests no longer forward any tool the upstream runs: `web_fetch*` and every `openrouter:*` tool are dropped alongside the `web_search*` tools already removed. Function tools are untouched.
- The chat-completions settle for a free-model request now carries exactly the cost the upstream reported in `total_cost_usd`, where it always sent `0` before, as the `/v1/messages` and `/v1/responses` settles already do. No request content is involved. horse-power charges the caller for a free-model request only when that cost is above zero.
