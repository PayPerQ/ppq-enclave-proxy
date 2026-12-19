---
heading: Fireworks takes images on its Spot route and inside `/v1/messages` tool results
backend: Backend counterpart: PayPerQ/horse-power#1695.
privacy: changes
---
- A request that carries an image is now admitted on the Fireworks Spot route, on `/v1/chat/completions` and `/v1/messages`, when the model takes images. Until now Spot refused every such request and Fireworks Standard or OpenRouter served it.
- `/v1/messages`: an image inside a tool result is admitted on Fireworks, Standard and Spot, under the same media types and size limits as an image in a user turn. A PDF or a tool reference inside a tool result is still admitted on Anthropic's wire only.
- **This changes the recipient for those requests**: Fireworks serves them, where OpenRouter and the host it chose did before. No new recipient is added.
