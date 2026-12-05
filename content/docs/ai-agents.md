# AI agents

Connect an AI client to Kofra MCP to search these docs, read the API reference, or manage your
workspace with a scoped API token. Documentation is available without a token.

Using Codex CLI? [Connect to Kofra and read a bucket](https://mcp.kofra.app/docs/codex-quickstart.md).

```sh
claude mcp add --transport http kofra-docs https://mcp.kofra.app/docs
```

## The documentation server

| | |
|---|---|
| Endpoint | `https://mcp.kofra.app/docs` |
| Transport | Streamable HTTP, stateless; protocol revision `2026-07-28` and 2025-era clients |
| Login | None for docs |
| Tools | `docs_search`, `docs_read` |
| Resources | `kofra://docs/<slug>`, `kofra://openapi`, `kofra://errors/<code>` |

For any other MCP client, add a remote server with the endpoint above and the Streamable HTTP
transport. The list of endpoints is also published at `/.well-known/mcp.json`.

### Tools

- `docs_search`: find pages by words. Takes `query` and an optional `limit` (1 to 20, default 5).
  Answers with ranked matches, each with a `slug`, `title` and `snippet`.
- `docs_read`: read one page by its `slug`. Answers with the page in Markdown.

Both tools only read. They never change anything and never fetch other sites.

### Resources

- `kofra://docs/<slug>`: each documentation page in Markdown, for example
  `kofra://docs/errors/bucket_not_found`.
- `kofra://openapi`: the OpenAPI 3.1 contract of the Kofra API.
- `kofra://errors/<code>`: one entry of the error catalogue as JSON.

## Prompts to try

- "Using the Kofra docs, show me the curl command that creates a bucket."
- "What does the Kofra error `idempotency_key_reused` mean, and how do I fix it?"
- "Which scopes does an API token need to list access keys?"

To go from an agent's bucket check to a verified S3 upload, follow
[Upload your first object](https://mcp.kofra.app/docs/first-object.md).
If your object is already in Kofra, follow
[Download an object with a read-only S3 key](https://mcp.kofra.app/docs/read-only-download.md).

## Workspace management

Create a scoped API token in the Kofra console. Set `KOFRA_API_TOKEN` in the environment that launches
Claude Code and add this configuration to `.mcp.json`:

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

Other Streamable HTTP clients can use the same endpoint and send `Authorization: Bearer <token>`
on each request. The server forwards the token to the Kofra API, which checks its scope and restrictions.

If the hosted endpoint returns `ip_not_allowed` for your token, run the stdio server from a network
address the token permits. [Local stdio setup](https://github.com/TogetherWeOwn/kofra-mcp#connect-a-client)

### Read-only usage quickstart

1. In the [Kofra console](https://console.kofra.app), select your workspace and create an API token
   with only `usage:read`. Configure your MCP client with that token using the setup above.
2. Call `whoami` with `{}`. Check that `workspace_id` identifies the workspace you expect and that
   `scopes` includes `usage:read`.
3. Call `usage_current` with `{}` to see current stored bytes, storage limits and transfer allowances.
   Before a larger upload, check `upload_24h.remaining_bytes` and `resets_at`. Use `as_of` to see when
   the snapshot was taken. A `null` amount means no numeric limit was reported.
   If `upload_24h.measured` is `false`, the counter is unavailable. An omitted flag leaves measurement
   availability unknown. Treat the snapshot as a capacity estimate and check again before a large transfer.
4. Call `usage_get` with the UTC dates you want to inspect. For example, to read one day, pass
   `{"start_date":"2026-11-01","end_date":"2026-11-01"}` and replace both dates with the day you want.
   Kofra keeps daily usage rows for 400 days. On the first call, `data: []` with `next_cursor: null`
   means no retained rows match the requested dates.

If workspace tools are missing or a call fails,
[troubleshoot your first Kofra MCP call](https://mcp.kofra.app/docs/first-call.md).

### Workspace tools

| Tool | Required scope | Action |
|---|---|---|
| `whoami` | Any valid token | Read the workspace ID, token ID, effective scopes, bucket and IP restrictions, agent flag and expiry. |
| `buckets_list`, `bucket_get` | `buckets:read` | List buckets or read one bucket. |
| `bucket_create` | `buckets:write` | Create an empty bucket. |
| `bucket_delete` | `buckets:delete` | Requires `confirm: true` once the user approves. Kofra requires signed-in console confirmation to delete an empty bucket. |
| `keys_list` | `keys:read` | List S3 access keys and their grants. |
| `key_create`, `key_rotate` | `keys:write` | Get a link to the console to issue a scoped key and reveal its secret once. |
| `key_revoke` | `keys:write` | Revoke an S3 key and its presigned URLs. Requires `confirm: true` once the user approves. |
| `usage_current` | `usage:read` | Read current workspace storage, upload capacity and reset time, and download allowance. |
| `usage_get` | `usage:read` | Read daily peak storage, uploaded and downloaded bytes, and approximate request counts between inclusive UTC `start_date` and `end_date`. |

For a paged result, supply `next_cursor` as `cursor` on the next call with the same filters. An `insufficient_scope` result means the API token needs the scope listed for the tool.

Bucket deletion is empty-only. The console shows newly issued S3 secrets once, so switch clients to the
replacement key before revoking the old one.
