---
heading: a proxied request is released when horse-power answers before its body is complete
backend: none
privacy: changes
---
- On the routes the enclave proxies to horse-power, when horse-power's response ends before the request body has reached it in full, the enclave now closes that upstream request and its connection instead of keeping them open for the rest of the body. Before, they stayed open until the body completed or horse-power closed the connection.
- The client still receives horse-power's whole response, trailers included. What is left of its request body is read and discarded in the enclave rather than forwarded, so less of that body leaves the enclave than before and nothing new does; the client's connection stays open for its next request. A request whose body is complete when the response ends is forwarded as before, and routes served in the enclave are not involved.
