---
heading: Abliterated Large Flash v2 may be served by Abliteration AI, with Venice as its fallback
backend: Backend counterpart: PayPerQ/horse-power#1693.
privacy: changes
---
- `abliteration/abliterated-model-large-flash-v2` and the id it was first listed under, `venice/abliteration-abliterated-model-large-flash-v2`, may reach `api.abliteration.ai` or `api.venice.ai`, like the two Abliteration AI models Venice already hosts. Until now the `venice/` id could reach Venice only. **This adds a recipient for those requests**: Abliteration AI now receives them directly, where before they reached it through Venice.
- The model's sampling limits are checked before the request leaves on both routes: `temperature` above 2 or `top_p` of 0 is refused by name.
