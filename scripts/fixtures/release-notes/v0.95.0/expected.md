## v0.95.0 (2026-12-04) — Three Claude Code request shapes on `/v1/messages` are served direct (#476)

- Claude Code sends three shapes on `/v1/messages` that the direct gate refused, so those requests were served by OpenRouter. Each is enabled by an `anthropic-beta` and is answered 400 without it:
  - a top-level `safeguards` array (beta `dangerous-tool-use-*`);
  - a message-level `output_config` on a mid-conversation `system` message (beta `per-turn-control-*`);
  - `tool_addition` content blocks (beta `mid-conversation-tool-changes-*` or `inline-tools-*`).
- **`safeguards`** is admitted for every row and dropped by the shared projection. The relay re-attaches it for a provider on Anthropic's own wire (`anthropic`, `respan`) when the caller sent the beta; without the beta the request still goes direct, with the field removed. No other direct provider receives it. `safeguard_results` reaches the caller untouched.
- **A message-level `output_config` and `tool_addition` blocks** are admitted for a provider on Anthropic's wire only, and sent as they came. Without the beta the candidate is skipped under the reason the gate gave before, and OpenRouter serves as it did. Every other provider keeps refusing both.
- The reasoning effort reported to horse-power at authorize is the last message-level `output_config.effort` when a message carries one, ahead of the request-level setting.
- The chat-completions dialect and the OpenRouter fallback are unchanged.
- Built on v0.94.0 (`80f9eee`) with #476 alone. No backend prerequisite.

| | |
|---|---|
| PCR0 | `984c771044e673e0e3f9422c9ac67f511d6725d43ff20c47a970daf426268eee5f1fb0d3541c00663a5d442a9825344d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `9ab2cb73e56b81c745230398195e026a9b2d6a8ecfce0e486fe4d022e007b8361710ae8a5ea2ad8bf409d613ebe57976` |
| Source | `7db0ccf` |
| Build | run 47220714057 |
| Cutover | run 47222163606; fleet refresh 47283036178, Successful (06:39Z–07:04Z on 2026-12-04) |
| Previous | `e12cb545a890e4535042e27b4c9e5f8e08ee47fe3a1d7ecfdb1a768cc66cb869553cb96df3bd7370a3bb19fa26fa7ce8` (v0.94.0) pruned |
