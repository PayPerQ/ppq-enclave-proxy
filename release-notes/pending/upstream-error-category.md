---
heading: a provider's request error is recorded with its kind, recognised from the error message
backend: Backend counterpart: PayPerQ/horse-power#1765.
privacy: changes
---
- When a provider answers 4xx (other than 401 and 429), **its error message is now tested against a fixed list of wordings**, and the name of the first that matches is recorded: `category`, one of a closed set such as `thinking_signature`, `tool_use_unanswered`, `prompt_too_long`. Until now the message was not read at all. The message is still never copied, logged or sent anywhere; what leaves is one name from the list, or nothing.
- The request path a provider writes in front of its message (`messages.1.content.0: …`) is now read as the field the error is about, rebuilt from the same closed list of request-field names as an envelope's own `param`. An envelope's own `param` is used when it has one.
- Every wording is matched only at the start of the message, after that path, so text the message quotes from the request cannot select a name.
- The category rides each `failed` candidate in the trace and the error report (`upstream_category`), re-checked against the closed set at both boundaries. Tinfoil's errors stay status-only.
