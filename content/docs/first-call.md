# Troubleshoot your first Kofra MCP call

If Kofra MCP only shows documentation tools or your first workspace call fails, follow the step
that matches what you see.

## Only documentation tools appear

If you see only `docs_search` and `docs_read`, check the connection in your client.

- For **remote HTTP**, use `https://mcp.kofra.app/mcp` for workspace tools. The `/docs` endpoint serves
  public documentation. Make sure your client sends a single `Authorization: Bearer <token>` header
  on every request.
- For **local stdio**, set `KOFRA_API_TOKEN` in the environment of the process that launches the server.

Use an API token from **Account → API tokens** in the [Kofra console](https://console.kofra.app).
S3 access keys are for S3 clients. Supply the API token through the client's credential setting or
environment and keep it out of chat. Reconnect after updating the configuration, then refresh the
tool list. See the [Codex CLI quickstart](https://mcp.kofra.app/docs/codex-quickstart.md) or the
[AI agent setup guide](https://mcp.kofra.app/docs/ai-agents.md#workspace-management).

## Workspace tools appear but the call fails

Start with `whoami` using `{}`. This checks the API token and returns its workspace, effective
scopes and bucket restrictions.

| What you see | What to check |
|---|---|
| `unauthenticated` or `token_expired` | Check that your client supplies the active console API token. Replace a revoked or expired token, reconnect and retry `whoami`. |
| `ip_not_allowed` | Run the [local stdio server](https://github.com/TogetherWeOwn/kofra-mcp#connect-a-client) from a network address permitted by the token. |
| `whoami` shows the wrong workspace | Select the intended workspace in the console and use a token issued there. Reconnect and verify with `whoami`. |
| `insufficient_scope` | Compare the token's scopes with the scope listed in the tool description. For the bucket read below, use `buckets:read`. |
| `role_forbidden` | Ask a workspace Owner or Admin to check whether your role allows the operation. |
| `bucket_not_allowed` or `bucket_not_found` | Check the workspace, the exact bucket name and the token's bucket restrictions. With `buckets:read`, call `buckets_list` to see the buckets visible to the token. |
| `internal_error` or `contact Kofra support` | If the tool error ends with `Kofra request ID: req_...`, send that ID to Kofra support. It identifies the failed request without sharing your token. |

## Verify the first bucket read

Use a token with just `buckets:read` and access to a bucket you can read. Call `bucket_get` with
`{"bucket":"my-bucket"}`, replacing `my-bucket` with the exact bucket name. The call succeeds when
it returns that name, `stored_bytes` and `object_count`. An empty bucket returns zero for both counts.
