---
heading: idle client connections are kept for 60 s instead of 5, and a worker remembers the token count of a message it has measured
backend: Tracking issue: PayPerQ/horse-power#1771. No backend change.
privacy: changes
---
- **An idle client connection is kept for 60 s** (Node's default of 5 s until now), advertised in `Keep-Alive: timeout=N` as the 5 s was. The value can be set per fleet in the init blob (`client_keep_alive_seconds`, clamped to 5..240).
- A connection older than about four minutes (jittered by 10%) is retired: its next response carries `Connection: close`. Each worker caps its idle connections in total and per client address; over a cap the longest-idle connection is closed. A connection with a request in flight is never closed by these.
- **A worker now keeps, for each message it has measured, a 16-byte hash and its token count**, so the next turn of a conversation counts only what is new. The hash is keyed by a random per-process salt and the caller's credential; no text is kept; an entry is written only after the backend authorized the request and is gone 30 minutes after its last use. Nothing about it leaves the enclave except two totals on `/health`.
- The count sent to the backend is unchanged for every request that was counted before. A request with more than 2M characters of text, which was not counted, is now counted once its earlier messages are remembered.
- `/health` gains `connections` and `count_memo`: integers per worker.
- The release workflow starts the build host's enclave with the fleet's sizing (6 vCPU, 8192 MiB, 6 workers) by default.
