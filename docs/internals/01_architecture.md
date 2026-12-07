# Architecture

## Runtime

One Cloudflare Worker (`kofra-mcp-docs`, entry `src/index.ts`) serves stateless MCP over Streamable HTTP through `agents/mcp`'s `createMcpHandler`. The same server runs locally over stdio from `src/stdio.ts`.

- **Data:** none beyond the content bundle. `generated/content.json` is compiled into the Worker as a Text module. There is no database, KV, R2, Durable Object, queue or service binding.
- **Bindings:** a Worker Loader (`PRIVATE_API`) for private API calls and version metadata (`CF_VERSION_METADATA`).
- **Exposure:** the production Worker serves `mcp.kofra.app` through a Custom Domain. Releases turn its `workers.dev` and per-version preview URLs off.
- **Environments:** GitHub `production` (Worker `kofra-mcp-docs`, `api.kofra.app`), deployed on every merge to `main`, and `staging`, the credentials for per-PR preview Workers (`ts-kofra-mcp-pr<n>` on `workers.dev`, staging Kofra API). The wrangler config defines no environments; the release script supplies them.
- **Costs:** Workers and Dynamic Workers usage, with retained Logs and sampled Traces (`wrangler.jsonc`).

## Trust boundaries

- The public documentation server is read-only and holds no account data.
- Browser requests must come from an exact allow-listed origin (`https://kofra.app`, `www.`, `console.` or `mcp.`
  on https, default port); local origins are accepted only when the server itself runs locally. Anything else
  gets 403, and `Access-Control-Allow-Origin` echoes the accepted origin, never `*`. Non-browser clients send no
  `Origin`.
- Successful static HTTP responses use `public, max-age=3600`. MCP HTTP responses and errors use
  `no-store`. Static content is checked at build time and account tool results are validated and sanitised.
- The workspace endpoint forwards the caller's bearer only to `api.kofra.app` (or the staging API on staging).
- A Dynamic Worker sends workspace API requests outside the parent Worker's telemetry pipeline, so its
  retained traces omit workspace API paths.

## Content flow

Copied content comes from kofra-api by `tools/sync-content.mjs`; `tools/generate.mjs` turns `content/` into
`content/docs/api/*.md`, `generated/` and `discovery/`. Never edit the copied or generated files by hand:
`vp run build` fails when they are stale.
