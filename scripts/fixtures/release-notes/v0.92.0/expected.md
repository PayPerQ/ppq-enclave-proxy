## v0.92.0 (2026-12-01) — ElevenLabs speech: `optimize_streaming_latency` no longer sent (#527)

- `POST /v1/audio/speech` no longer adds `optimize_streaming_latency` to the ElevenLabs request. ElevenLabs refuses the parameter on `eleven_v3_conversational`, `eleven_v4` and `eleven_v4_turbo`, which could not be served; they now are.
- Built on v0.91.0 (`d4de321`) with #527 alone. No backend prerequisite.

| | |
|---|---|
| PCR0 | `e1ed90b20c1cda1dfdbad4f52b567bdffc25bdce1831e8c7569e45e5aacd261dc97c99b7947433f2fabdda3ae30c5fa3` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `4cf00851d1cc968ecb0afd892758a261f20d74a3121e0b3d9307f2f6082c71da796d21c8fffe0cee9459a67c39e45a56` |
| Source | `f7a6fb8` |
| Build | run 46642471354 |
| Cutover | run 46647983911; fleet refresh 46648355073, Successful (12:48Z–13:09Z) |
| Previous | `1786f69ec95c3d292b806c7c8acea8b1065c605dca417e4a4de67fffd8588547cd2d1553a99b61515051e5aa956dfd71` (v0.91.0) pruned |
