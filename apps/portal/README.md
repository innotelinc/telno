# telno-portal

One front door for the Telno estate. Five things live on five machines — the
platform, the system console, the world directory, the estate landing page and
CHRIST — and this service puts them behind one local URL.

It is a proxy, not a page of iframes: two of the apps refuse to be framed
(`X-Frame-Options` and `frame-ancestors`), and a browser cannot be talked out of
that from the outside, so the header has to stop being sent. Each app is
re-served at the root of its own port with the path passed through untouched.

`proxyUpgrade()` in `server/index.mjs` forwards WebSocket upgrades — including
the `upgrade` hop header — so the softphone's SIP-over-WebSocket relay
(`/sip-ws`) survives the proxy. Without it the upgrade reached the platform as a
plain GET and registration failed.
