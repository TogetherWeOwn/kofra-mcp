# Kofra MCP User Guide

Kofra MCP lets an AI agent read Kofra's public documentation and, with a scoped Kofra API token, manage a Kofra workspace. It runs at `https://mcp.kofra.app`:

- `https://mcp.kofra.app/docs`: public documentation only. Anonymous.
- `https://mcp.kofra.app/mcp`: workspace management and documentation. Send a Kofra API token as a bearer; without one it offers only the documentation tools.

## Connect Claude Code

Put this remote configuration in Claude Code's `.mcp.json`. Set `KOFRA_API_TOKEN` in the environment
that launches the client to a scoped API token from the Kofra console.

```json
{
  "mcpServers": {
    "kofra": {
      "type": "http",
      "url": "https://mcp.kofra.app/mcp",
      "headers": { "Authorization": "Bearer ${KOFRA_API_TOKEN}" }
    }
  }
}
```

For anonymous docs, use `https://mcp.kofra.app/docs` and omit `headers`.

## Other clients

For Codex CLI, follow the [Codex bucket quickstart](../../content/docs/codex-quickstart.md).

Other Streamable HTTP clients can use `/mcp` and send the bearer header on every MCP request. The Worker forwards it only to `api.kofra.app`.

To run the server locally over stdio, see [Install](./install.md).

## Check the connection

To verify your connection with a token scoped to `usage:read`, follow the
[read-only usage quickstart](../../content/docs/ai-agents.md#read-only-usage-quickstart). The agent guide also
lists the workspace tools, required scopes and console approval rules.
