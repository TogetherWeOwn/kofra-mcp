# Kofra quickstart for Codex CLI

Add Kofra MCP to Codex CLI and read the name, stored bytes and object count for one bucket.

## Set up the connection

1. [Install Codex CLI](https://developers.openai.com/codex/cli) and sign in to Codex.
2. Select your workspace in the [Kofra console](https://console.kofra.app). Have a bucket you can
   read, or create a test bucket there. Under **Account → API tokens**, create a token with just
   `buckets:read` and restrict it to that bucket.
3. Register Kofra once. Codex stores the environment variable name in its MCP configuration.

```bash
codex mcp add kofra --url https://mcp.kofra.app/mcp --bearer-token-env-var KOFRA_API_TOKEN
```

4. Run this in Bash to start Codex. If you use another shell, run `bash` first. When prompted, paste
   the Kofra API token and press Enter. The token is read without echoing and stays in the subshell
   that launches Codex.

```bash
(
  read -rs -p 'Kofra API token: ' KOFRA_API_TOKEN &&
  printf '\n' &&
  export KOFRA_API_TOKEN &&
  codex
)
```

Repeat the second block whenever you start a new session, or launch Codex with `KOFRA_API_TOKEN`
supplied by your secret manager. Keep the token out of prompts and shared configuration.

## Read your bucket

1. In Codex, run `/mcp` to check that `kofra` is active. Ask: “Use Kofra MCP to call `whoami` and show
   the workspace ID, scopes and bucket names.” Check the workspace, the `buckets:read` scope and your
   bucket before continuing.
2. Ask: “Use Kofra MCP to call `bucket_get` for `my-bucket`. Show its name, stored bytes and object
   count.” Replace `my-bucket` with your bucket's exact name. A response with that name and the two
   counts confirms the connection works. Both counts can be zero for an empty bucket.

If `kofra` failed to start, is missing or shows only documentation tools, run `codex mcp get kofra`
to verify the `/mcp` URL and `KOFRA_API_TOKEN` setting. Then launch a new Codex session with the token
in its environment. If `bucket_get` returns `insufficient_scope` or `bucket_not_allowed`, check the
token's `buckets:read` scope and its bucket list in the console. For other errors, see
[Troubleshoot your first Kofra MCP call](https://mcp.kofra.app/docs/first-call.md).

To put a file in your bucket and verify it with an S3 client, follow
[Upload your first object](https://mcp.kofra.app/docs/first-object.md).
