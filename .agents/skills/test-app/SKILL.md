---
name: test-app
description: Run Kofra MCP locally and call it with an MCP client.
---

Run `vp run dev` (wrangler dev, local Workers runtime) and call what you changed: `curl -s http://localhost:<port>/llms.txt` for the static routes, or an MCP client against `http://localhost:<port>/docs` and `/mcp`. For the stdio server, run `vp run build:stdio` and launch `node dist/kofra-mcp.mjs`. `vp run test:e2e` drives both with the MCP SDK client. No Cloudflare account is needed; workspace tools need a scoped Kofra API token in `KOFRA_API_TOKEN`.
