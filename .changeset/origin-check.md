---
'@praxem/core': minor
'@praxem/node-ws': minor
---

Actions, reads and socket upgrades from another site are refused. Browsers send cookies with cross-site handshakes and POSTs, so with cookie auth another site's page could otherwise open a socket or run an action as the signed-in user. A request whose `Origin` isn't the page's own now gets `403` (`forbidden` for HTTP). Requests with no `Origin`, such as servers, scripts and tests, still pass. Serving the app from another origin than the API, or behind a proxy that rewrites `Host`? List the origins with `createPraxem({ allowedOrigins })`, or pass `'*'` to turn the check off. `originAllowed` is exported for hosts that check upgrades themselves.
