# Find the Codex guide

A user can look up the Codex setup instructions without connecting a workspace.

## Sub-features

- `guide-search` finds the setup page by query.
- `guide-read` opens the returned URI and checks the complete page against the public Markdown.

## How to get to it (user POV)

Connect an MCP client to `/docs` or `/mcp` without a bearer. For stdio,
[build the server](../../../../docs/user/install.md#local-stdio), then launch
`node dist/kofra-mcp.mjs` without a token. The same guide is at `/docs/codex-quickstart.md`.

## Driving it with verify

Preconditions:

- The doctor passed with the [Codex quickstart](../../../../content/docs/codex-quickstart.md) in the bundle.

Run `"$verify" guide` once for all entries.

- **Open the page.** Expect `GET /docs/codex-quickstart.md` to return 200 and the heading `Kofra quickstart for Codex CLI`.
- **Search.** On each connection, `docs_search` with `{"query":"connect codex to kofra","limit":1}` must return `kofra://docs/codex-quickstart`.
- **Read.** Pass the hit URI as `slug` to `docs_read`. Require untruncated Markdown and the GET digest on all three read lines.

## Gotchas

Both the tool's text and its structured reply must match the page. A missing hit fails the journey.
Do not substitute a known slug or execute the setup commands in the page.
