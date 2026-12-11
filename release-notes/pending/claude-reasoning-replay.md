---
heading: Claude thinking a client sends back without a signature is dropped before OpenRouter, and a failing answer counts once toward the reasoning-title breaker
backend: Backend counterpart: PayPerQ/horse-power#1565.
privacy: changes
---
- On a Claude request bound for OpenRouter, Claude thinking in an assistant turn's `reasoning_details` that carries no signature (`reasoning.text`, `anthropic-claude-v1`, as the direct routes relay it since #567) is dropped before the request leaves. Anthropic cannot verify unsigned thinking blocks, so a client replaying them could fail the turn. Blocks that carry a signature, OpenRouter's own, are kept whole. Less leaves the enclave, nothing new.
- Reasoning titles: when several paragraphs of one answer are waiting on titles and the title model fails, that answer counts once toward the worker's breaker. One answer can no longer pause titles for every answer on the worker.
