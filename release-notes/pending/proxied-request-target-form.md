---
heading: only an origin-form request-target is proxied to horse-power
backend: none
privacy: changes
---
- On the routes the enclave proxies to horse-power, a request or an Upgrade whose request-target is not origin-form (a path starting with `/`) is now answered `400` by the enclave and is not proxied. That covers absolute-form (`GET http://host/path`) and asterisk-form (`OPTIONS *`). Before, such a target was forwarded as typed. This narrows what leaves the enclave: such a request is no longer forwarded, and nothing is sent anywhere new.
- HTTP clients send absolute-form only to a forward proxy, which `api.ppq.ai` is not; origin-form requests, with or without a query, are proxied as before.
- Routes served in the enclave are not involved, and an absolute-form spelling of one keeps its `404`.
