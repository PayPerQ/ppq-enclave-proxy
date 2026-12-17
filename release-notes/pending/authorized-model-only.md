---
heading: a caller's fallback models are dropped on every request, not only on free models
backend: Backend counterpart: PayPerQ/horse-power#1629.
privacy: changes
---
- `models`, `fallbacks` and `route` are dropped before the request leaves, on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, for every model. Until now this applied to free models only. **This removes recipients**: a request no longer reaches another model, its provider, or the moderator used for that model's lab, through a caller's fallback list.
- How the `provider` object is handled does not change. If no host can serve the request's model, the caller now gets the upstream's error instead of an answer from one of its fallback models.
