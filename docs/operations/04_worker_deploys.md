# Worker deploys

A maintainer starts [Deploy production](./03_release.md#deploying-production) by hand.
The workflow calls [`tools/release/mcp-release.mjs`](../../tools/release/mcp-release.mjs) with `TARGET=production`.
The `kofra-mcp-docs` Worker serves `https://mcp.kofra.app` and uses `api.kofra.app` for workspace requests.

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
its secrets, and waits up to 30 seconds for Cloudflare to report it gone. The checker's trigger expires after five minutes.

The hourly [`test-site-sweep.yml`](../../.github/workflows/test-site-sweep.yml) workflow runs on `main`
in the `staging` environment. It removes only orphaned release checkers at least one hour old.
The entire Worker name must match `ts-kofra-mcp-releasecanary-checker-[0-9a-f]{24}`.
The sweep skips a Worker if its inventory record changes and stops if a checker has a custom domain.

## Environment setup

Both GitHub environments use `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` for the same Workers account.
The account needs a registered `workers.dev` subdomain for the checker trigger.

- `staging` has no protection rules. The sweep needs only the Cloudflare secrets to list Workers and
  custom domains and delete expired checkers.
- `production` admits only `production-*` tags and has no reviewers or wait timer. The deploy token needs
  account-level Workers Scripts Write and, on the `kofra.app` zone, Zone Read, DNS Read and Workers Routes Write.
  Set the `MCP_CANARY_TOKEN` and `MCP_CANARY_WORKSPACE` secrets and the `MCP_HOST` variable here.

## Watching and rolling back

A merge deploys nothing. After a deploy, watch health and errors, and fix forward or roll back promptly if a regression appears.

Use `Kofra-Request-Id` to look up an HTTP request in Workers Logs and sampled Traces. Logs retain
the request ID, method, route category and status.

To roll back, run `vp exec wrangler rollback <known-good-version-id> --name <worker>` with that environment's
token, naming `kofra-mcp-docs` explicitly. Each release log prints the version
it deployed. To switch the service off, detach the Custom Domain.
