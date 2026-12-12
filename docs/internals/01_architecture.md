# Architecture

## Runtime

One stateless Cloudflare Worker (`src/index.ts`) and a local stdio process (`src/stdio.ts`) serve the same
`createServer()`. Their only data is the content bundle, `generated/content.json`. The Worker build compiles it
in, and the stdio build leaves it external, so `dist/kofra-mcp.mjs` reads it from `generated/` at start.
See [Worker deploys](../operations/04_worker_deploys.md) for hosts and environments.

## Trust boundaries

Update the [tests](15_testing.md) when a trust boundary changes.

- The documentation server is read-only and holds no account data.
- A browser request needs an exact allow-listed origin, which is echoed back, never `*`. Local origins work
  only when the server itself runs locally.
- Only a successful static response is cacheable. MCP responses and errors are `no-store`.
- The workspace endpoint forwards the caller's bearer only to the Kofra API origin.
- Workspace API calls run in a Dynamic Worker outside the parent Worker's telemetry, so retained traces omit
  workspace API paths.

## Content flow

A clean build cannot establish that [copied content](00_glossary.md) matches the upstream commit.
