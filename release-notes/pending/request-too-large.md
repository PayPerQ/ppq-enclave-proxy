---
heading: a request body over the size limit is answered with 413 instead of a dropped connection, and chat completions accepts 32 MB
backend: none
privacy: changes
---
- **A request body over the route's limit now gets `413`** with a message naming the limit, on chat completions, Messages, Responses, decisions, speech and the private relay. Until now the connection was destroyed mid-upload, so the client saw a network error. The rest of the body is read and discarded (never kept) so the answer can be delivered; the discard stops after as much again as the route's limit (32 MB at most) or 30 s, and the connection is then closed two seconds after the answer is written.
- **Chat completions accepts 32 MB**, up from 25 MB, matching Messages and Responses. The private relay stays at 25 MB.
- The `request_unreadable` report to the backend carries a `reason` where this build knows it: `too_large`, `bad_json` or `not_initialised`.
