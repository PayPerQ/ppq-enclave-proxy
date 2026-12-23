---
heading: a provider.only list is an allow-list of who may serve the request
backend: Backend counterpart: PayPerQ/horse-power#1742.
privacy: no change
---
- A request's `provider.only` list is honoured by a direct route when that route's provider is one of the entries. Before, every entry had to name it, so a list such as `["anthropic", "google-vertex"]` was served through OpenRouter. `provider.order` is unchanged: its first entry must still name the route's provider.
- A `provider.only` entry naming `anthropic` is served by Anthropic's own API and no longer by the Respan gateway in front of it: the list restricts who may serve the request, and a gateway is one more party than it names. `only: ["respan"]` selects the gateway. A `provider.order` naming `anthropic` is a preference and is served as before.
- A `provider.only` or `provider.order` entry naming a Vertex region (`google-vertex/us-east5`) no longer counts as the direct Vertex route, which is served from the global endpoint only. Such a request goes to OpenRouter, where the region is applied. `google-vertex` and `google-vertex/global` still do.
