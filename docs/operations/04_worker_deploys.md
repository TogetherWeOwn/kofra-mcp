# Worker deploys

The `Deploy production` workflow runs only when a maintainer starts it, and the `MCP preview` workflow on a labeled pull request ([03_release.md](./03_release.md)). Both call [`tools/release/mcp-release.mjs`](../../tools/release/mcp-release.mjs) to deploy, with `TARGET=production` or `TARGET=preview`.

## What a deploy does

`mcp-release.mjs` uploads the bundle in `release-bundle/` unchanged with Wrangler,
turns `workers.dev` and per-version preview URLs off and attaches the Custom Domain. It refuses a hostname
that another Worker, a DNS record or a matching Workers Route already serves. The public probes check
discovery and search anonymously and verify that `/mcp` offers only documentation tools without a bearer.

A temporary checker Worker runs the workspace canary through a private service binding to the release
Worker. Its short-lived `workers.dev` trigger takes a signed assertion and returns a signed success proof.
A failed canary returns the failed check's fixed message instead, which the deploy log prints. Any other
error returns a generic message, so the log never quotes an API reply or the fixture bearer.
The log adds the HTTP status, plus the `cf-ray` value and Cloudflare error code when the reply has them, and
never page markup. The trigger call asks for Cloudflare's
[JSON error format](https://developers.cloudflare.com/fundamentals/reference/error-responses/), and only that format names a code. The
release waits up to 90 seconds for the trigger to start serving: it calls again after a network error, a 404,
or a 503 with [Cloudflare error 1105](https://developers.cloudflare.com/workers/observability/errors/#error-1105-temporarily-unavailable).
Any other reply without the signed proof fails the deploy at once.
The fixture bearer is a checker Worker secret. The canary verifies the empty fixture workspace's identity,
reads buckets and usage with the `buckets:read` and `usage:read` scopes, and checks that invalid credentials
and out-of-scope reads are refused. Rotate the fixture token more than 14 days before expiry. Both probe
paths verify `Kofra-MCP-Version` against the deployed version and require a `Kofra-Request-Id` response
header. A new version reaches the edge gradually, so each probe resends a request that an earlier version
answered, up to 30 times two seconds apart, before it fails. The release deletes the checker, including
its secrets, and waits up to 30 seconds for Cloudflare to report it gone. The checker's trigger expires after five minutes. The hourly test
Worker sweep (`.github/workflows/test-site-sweep.yml`) deletes orphaned release checkers once they are at least one hour old.

| Target       | Worker               | Host                                                      | Workspace API     |
| ------------ | -------------------- | --------------------------------------------------------- | ----------------- |
| `production` | `kofra-mcp-docs`     | `https://mcp.kofra.app` (Custom Domain)                   | `api.kofra.app`   |
| `preview`    | `ts-kofra-mcp-pr<n>` | its `workers.dev` address only; no route or custom domain | staging Kofra API |

`mcp-release.mjs destroy` (with `STAGE=pr-<n>`) deletes a preview Worker; the previews' cleanup workflow and the hourly sweep both call or mirror it.

## Environment setup

Each GitHub environment (`staging`, which previews use, and `production`) holds `CLOUDFLARE_ACCOUNT_ID`,
a `CLOUDFLARE_API_TOKEN` with account-level Workers Scripts Write and, on the `kofra.app` zone, Zone Read, DNS Read and Workers Routes Write, `MCP_CANARY_TOKEN`,
`MCP_CANARY_WORKSPACE`, and the `MCP_HOST` variable. The deployment account needs a registered `workers.dev`
subdomain for the checker trigger. Both environments use the same Workers account so the hourly sweep
can cover both. `production` admits only `production-*` tags and has no reviewers or wait timer; `staging` has no protection rules.

## Watching and rolling back

A merge deploys nothing. After a deploy, watch health and errors, and fix forward or roll back promptly if a regression appears.

Use `Kofra-Request-Id` to look up an HTTP request in Workers Logs and sampled Traces. Logs retain
the request ID, method, route category and status.

To roll back, run `vp exec wrangler rollback <known-good-version-id> --name <worker>` with that environment's
token, naming `kofra-mcp-docs` explicitly. Each release log prints the version
it deployed. To switch the service off, detach the Custom Domain.
