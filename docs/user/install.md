# Install Kofra MCP

Most clients need nothing installed: point them at `https://mcp.kofra.app/mcp` (see the [user guide](./README.md)).

## Local stdio

To run the same server as a local process over stdio:

1. Install Node 24 and the Vite+ CLI (`vp`).
2. From a checkout of this repository, run `vp i`, then `vp run build:stdio`.
3. Configure the client to launch `node` with `/absolute/path/to/kofra-mcp/dist/kofra-mcp.mjs` as its sole argument.

The process reads `KOFRA_API_TOKEN` from its environment. With the variable unset it serves docs.
