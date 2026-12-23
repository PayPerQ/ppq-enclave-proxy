---
heading: arlen-1 may be served by Abliteration AI, with Venice as its fallback
backend: Backend counterpart: PayPerQ/horse-power#1738.
privacy: changes
---
- `abliteration/arlen-1` and the id it was first listed under, `venice/arlen-1`, may reach `api.abliteration.ai` or `api.venice.ai`, like the three Abliteration AI models Venice already hosts. Until now the `venice/` id could reach Venice only. **This adds a recipient for those requests**: Abliteration AI now receives them directly, where before they reached it through Venice.
- The model's sampling limits are checked before the request leaves on both routes: `temperature` above 2 or `top_p` of 0 is refused by name, as are `min_p` and `logit_bias`.
