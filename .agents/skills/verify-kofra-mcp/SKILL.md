---
name: verify-kofra-mcp
description: Verify Kofra MCP guide lookup, tool visibility and HTTP discovery after a change. Run real MCP clients against the local Worker and stdio server in isolation.
---

# Verify Kofra MCP locally

## Launch

Start at the checkout root with Node 24 and [dependencies installed](../../../docs/operations/00_development.md).
Use Linux with Bash, GNU coreutils, `ip`, `ss` and `unshare` with user, network and PID namespaces enabled.
Only the primary agent starts these runs.

```bash
verify=.agents/skills/verify-kofra-mcp/scripts/verify
"$verify" doctor
```

Each foreground run checks the generated content, runs `vp run build:stdio` and starts local Wrangler.
Runs can overlap on a stable checkout. Each gets its own home, build directory and loopback network.
The bundled docs need no seed, account or migration.
Use [test-app](../test-app/SKILL.md) for an interactive session.

## Doctor

If anything looks wrong, rerun `"$verify" doctor`. Require HTTP 200 for the Codex guide.
On `/docs`, anonymous `/mcp` and stdio, require `kofra-docs` and exactly `docs_search` and `docs_read`.
Check the logged revision and server version. A failed namespace setup blocks the run.

## Drive

Choose the [feature](features/README.md) and run its command once. The guide repeats the doctor
on the connections it uses. The endpoint checks share one run.

```bash
"$verify" guide
"$verify" endpoints
```

## Evidence

Keep the log at the printed path under `.t3/verify-*/run.log`. Report the command, revision, entry points,
requests and observed replies. Require the mapped results, loopback alone, no remaining TCP listeners
and `exit 0`. Keep failures and report any missing entry point. Never attach credentials or account data.

Use the public client paths. The endpoint fixtures check tool visibility and one mocked `bucket_get`
reply over stdio. For any other workspace action, mock only the upstream API and check what it
received alongside the reply.
The [management checks](../../../test/management.test.ts) cover that boundary separately.

## Cleanup

Let the command finish or interrupt it through its own terminal. The launcher tears down the
private namespace and removes the run's `work` directory. Confirm `run.log` remains and `work` is gone.
Never stop another server or delete the proof directory.

## Helpers

[verify](scripts/verify) runs [`./guide.mjs doctor` or `./guide.mjs guide`](scripts/guide.mjs)
inside the disposable directory. Use the launcher so the client inherits the clean environment.
`endpoints` runs the existing [Worker](../../../e2e/smoke.test.mjs) and [stdio](../../../e2e/stdio.test.mjs)
checks against the same source snapshot.
