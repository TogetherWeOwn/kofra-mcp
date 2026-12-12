# Discover the Worker

A client can find the local documentation endpoint and tell whether a browser may connect.

## Sub-features

- `discovery-links` advertises the current origin.
- `discovery-indexing` keeps preview pages and errors out of indexes.
- `discovery-origin` accepts a permitted browser origin and rejects foreign ones.

## How to get to it (user POV)

Fetch `/.well-known/mcp.json`, `/llms.txt` and `/robots.txt` over HTTP. A browser client sends
its origin when it connects to `/docs`.

## Driving it with verify

Preconditions:

- The doctor passed. Use the Worker in the endpoint run.

Run `"$verify" endpoints` and check the HTTP results.

- **Find docs.** The discovery files must point to this run's `/docs` endpoint and `/docs/` pages.
- **Check indexing.** Require `Disallow: /` in `robots.txt` and `noindex` on pages and errors.
- **Connect.** Expect `POST /docs` with `Origin: https://kofra.app` to return 200 and echo that origin. Expect 403 for `https://evil.example` and `http://kofra.app`.

## Gotchas

The origin strings are request headers. All requests go to loopback. Stdio has no browser or discovery routes.
