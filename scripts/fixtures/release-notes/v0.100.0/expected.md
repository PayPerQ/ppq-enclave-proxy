## v0.100.0 (2026-12-10) — GPT turns on the direct routes ask for and relay reasoning summaries (#562); settles count OpenRouter's search tool and only the tool calls that executed (#559)

- GPT turns on the openai, azure and bedrock routes ask for `reasoning.summary: 'auto'` and relay the summary as `reasoning` and `reasoning_details`, the shape OpenRouter sends.
- Settles carry `web_search_calls`, `server_tool_calls` and the `'openrouter'` / `'unpriced'` engine labels. On `/v1/messages`, OpenRouter's search tool is counted, and only tool calls that executed are counted, with no fallback to the requested count. Counts only; no request content is involved.
- Built on v0.99.0 (`527c263`) with #562 and #559. No backend prerequisite.

| | |
|---|---|
| PCR0 | `aa330bedb1ab77f582bc1fadbc2d1dee3edaf0b6f59eceda37c58f41069ac59c865d930f4e373ab5c155d487ae647864` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ec150cc91851e0de189042b8e166a1a711cecda20dc6bad96d2c0bace97dc2420be8a0eff7acc4f297e3b5842bd42c4b` |
| Source | `3547d45` |
| Build | run 48425412385 |
| Cutover | run 48552535091; fleet refresh 48552922420, Successful (13:08Z–13:38Z) |
| Previous | `08c88d3265d0e379bbcc83d33b3249f1e213d01e5745d258133636dd4cf0c54155a4f62271cbcb868e5439f3629d7129` (v0.99.0) pruned |
