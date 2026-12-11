# Architecture

## Runtime

One stateless Cloudflare Worker (`src/index.ts`) and a local stdio process (`src/stdio.ts`) serve the same
`createServer()`. Their only data is the content bundle, `generated/content.json`. The Worker build compiles it
in, and the stdio build leaves it external, so `dist/kofra-mcp.mjs` reads it from `generated/` at start. There is
no database, KV, R2, Durable Object or queue. Bindings and telemetry are in `wrangler.jsonc`; hosts and
environments are in [04_worker_deploys.md](../operations/04_worker_deploys.md).

## Trust boundaries

`test/http.test.ts`, `test/hardening.test.ts` and `test/management.test.ts` pin each of these. Change the test
with the behaviour.

- The documentation server is read-only and holds no account data.
- A browser request needs an exact allow-listed origin, which is echoed back, never `*`. Local origins work
  only when the server itself runs locally.
- Only a successful static response is cacheable. MCP responses and errors are `no-store`.
- The workspace endpoint forwards the caller's bearer only to the Kofra API origin.
- Workspace API calls run in a Dynamic Worker outside the parent Worker's telemetry, so retained traces omit
  workspace API paths.

## Content flow

`tools/sync-content.mjs` copies the contract, error pages and SDK from a kofra-api commit; `tools/generate.mjs`
turns `content/` into `content/docs/api/*.md`, `generated/` and `discovery/`. `vp run build` fails when a
generated file is stale. Nothing re-checks copied files against kofra-api.
