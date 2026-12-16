---
heading: every request is served only by the model it names
backend: Backend counterpart: PayPerQ/horse-power#1629.
privacy: changes
---
- `models`, `fallbacks` and `route` are dropped before the request leaves, on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, for every model. Until now this applied to free models only. **This removes recipients**: a request no longer reaches another model, its provider, or the moderator used for that model's lab, through a caller's fallback list.
- A caller's `provider` preferences are still forwarded as before. If no host can serve the named model, the request now returns the upstream's error instead of an answer from another model.
