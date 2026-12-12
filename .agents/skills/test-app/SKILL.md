---
name: test-app
description: Run Kofra MCP locally and call it with an MCP client.
---

Run `vp run dev` and use the port it prints. No Cloudflare account is needed.
Check static routes with `curl -s http://localhost:<port>/llms.txt`. For MCP, connect a client to
`http://localhost:<port>/docs` or `/mcp`. For workspace calls, send the scoped bearer on each `/mcp` request.

For stdio, run `vp run build:stdio` and launch `node dist/kofra-mcp.mjs` from the client.
Set `KOFRA_API_TOKEN` in the server's environment for workspace calls.
