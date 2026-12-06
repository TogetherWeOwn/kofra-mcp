# Worker deploys

The release workflow ([03_release.md](./03_release.md)) calls [`tools/release/mcp-release.mjs`](../../tools/release/mcp-release.mjs) to deploy. Nightly releases deploy to staging; a stable release promotes the exact bundle the latest nightly deployed.

## What a deploy does

`mcp-release.mjs` uploads the bundle in `release-bundle/` unchanged with Wrangler,
turns `workers.dev` and per-version preview URLs off and attaches the Custom Domain. It refuses a hostname
that another Worker, a DNS record or a matching Workers Route already serves. The public probes check
discovery and search anonymously and verify that `/mcp` offers only documentation tools without a bearer.

A temporary checker Worker runs the workspace canary through a private service binding to the release
Worker. Its short-lived `workers.dev` trigger takes a signed assertion and returns a signed success proof.
The fixture bearer is a checker Worker secret. The canary verifies the empty fixture workspace's identity,
reads buckets and usage with the `buckets:read` and `usage:read` scopes, and checks that invalid credentials
and out-of-scope reads are refused. Rotate the fixture token more than 14 days before expiry. Both probe
paths verify `Kofra-MCP-Version` against the deployed version and require a `Kofra-Request-Id` response
header. The release deletes the checker, including
its secrets, and verifies its absence. The checker's trigger expires after five minutes. The hourly test
Worker sweep (`.github/workflows/test-site-sweep.yml`) deletes orphaned release checkers once they are at least one hour old.

| Environment  | Worker                   | Host                                  | Workspace API     |
| ------------ | ------------------------ | ------------------------------------- | ----------------- |
| `staging`    | `kofra-mcp-docs-staging` | the environment's `MCP_HOST` variable | staging Kofra API |
| `production` | `kofra-mcp-docs`         | `https://mcp.kofra.app`               | `api.kofra.app`   |

## Environment setup

Each GitHub environment (`staging`, `production`) holds `CLOUDFLARE_ACCOUNT_ID`,
a `CLOUDFLARE_API_TOKEN` with account-level Workers Scripts Write and, on the `kofra.app` zone, Zone Read, DNS Read and Workers Routes Write, `MCP_CANARY_TOKEN`,
`MCP_CANARY_WORKSPACE`, and the `MCP_HOST` variable. The deployment account needs a registered `workers.dev`
subdomain for the checker trigger. Both environments use the same Workers account so the hourly sweep
can cover both.

## Watching and rolling back

Deploy to staging first. After a production deploy, watch health and errors for at least 30 minutes, and roll back promptly if a regression appears.

Use `Kofra-Request-Id` to look up an HTTP request in Workers Logs and sampled Traces. Logs retain
the request ID, method, route category and status.

To roll back, run `vp exec wrangler rollback <known-good-version-id> --name <worker>` with that environment's
token, naming `kofra-mcp-docs` or `kofra-mcp-docs-staging` explicitly. Each release log prints the version
it deployed. To switch the service off, detach the Custom Domain.
