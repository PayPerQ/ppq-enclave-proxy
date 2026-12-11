## v0.91.0 (2026-12-01) — OpenRouter routing preferences absorbed on single-route models; refusals name the member (#524)

- For models with one route (`abliteration/*`, `venice/*`), a caller's OpenRouter `provider` object no longer refuses the request when it holds only routing preferences: `sort`, `allow_fallbacks`, an `order` whoever it names. Constraints the route cannot promise are still refused, under the member's name (`provider.max_price`, `provider.require_parameters`, `provider.data_collection`). Every other row is unchanged.
- A direct-only refusal's error report carries the upstream's own error `upstream_code` and `upstream_param` when Abliteration AI's error envelope was read. Identifiers only; the message never leaves.
- The `/v1/messages` translation drops a tool definition's `defer_loading` hint instead of refusing the request.
- Built on v0.90.0 (`8db820c`) with #524 alone. No backend prerequisite.

| | |
|---|---|
| PCR0 | `1786f69ec95c3d292b806c7c8acea8b1065c605dca417e4a4de67fffd8588547cd2d1553a99b61515051e5aa956dfd71` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ef870cbace9d596fe6a970913e3244bb9754f43c0830f4011fc8bf2aa2359bdcff971fe6fa36e0c9e64459924feb9592` |
| Source | `d4de321` |
| Build | run 46618918891 |
| Cutover | run 46628137650; fleet refresh 46628397038, Successful (10:37Z–11:06Z) |
| Previous | `e1837035873a156a05d24475d9ad1dfc3308e91a619bbb40e4bf1293685929112588247356029b695a76aec5dc645699` (v0.90.0) pruned |
