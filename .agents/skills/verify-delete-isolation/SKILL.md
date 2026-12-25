---
name: verify-delete-isolation
description: Check every bounded ordering of two Kofra MCP deletes. Use when changing /mcp authentication, bucket_delete, key_revoke, SDK request construction or private API dispatch.
---

# Verify destructive calls stay isolated

A declined call must make no API request. A confirmed call must send one DELETE with its own
bearer, target and idempotency key and return its own result.
Mixing callers could delete a bucket or revoke an S3 key in the wrong workspace.

From the checkout root with [dependencies installed](../../../docs/operations/00_development.md),
run the [bounded check](test/isolation.test.ts) with Node 24 and the locked Vitest 5.1.1.

```bash
node_modules/.bin/vp exec vitest --run --dir .agents/skills/verify-delete-isolation --bail=1 --reporter=minimal
```

Require 1,568 passes with no skips or errors. Vitest runs the real TypeScript handler and MCP
clients in process. The check controls RPC promises and blocks global fetch. Use synthetic data only.

## Read the schedule

A and B each choose legacy or modern MCP, `bucket_delete` or `key_revoke`, and one outcome.
Each letter advances that caller to the next boundary.

1. Start the call. For `decline`, send `confirm: false` and require an error before `open`.
   Otherwise, send `confirm: true` and wait for `open`.
2. Let `open` finish. Inspect the request at `ApiCall.send`.
3. Return 204 for `allow` or 403 for `deny`. Check the success target or the denial's request ID.

The check interleaves these steps in every order that preserves each caller's sequence.
Two confirmations give 20 orders, one gives four and none give two.
Each caller has a distinct fixed bearer, target and idempotency key. Both use the default API
origin and separate mock RPC targets. Opens succeed. Node schedules work between boundaries.
The check excludes other promise timings, cancellations, additional calls, the Dynamic Worker
beyond `send`, live scope enforcement and stdio.

## Investigate a failure

Append `-t` with the quoted failing test name to replay one schedule.
For example, in `ABBAAB`, A starts, B starts and B opens first. If headers wait in a shared
queue, B sends A's bearer and idempotency key to B's target.

Trace the first mismatch through the functions below. Report a reachable violation with the
schedule and observed effect. A timeout alone proves nothing. If the RPC contract or suspension
points changed, correct the model and rerun. Change the property only for a documented change
in the contract.

## Coverage and upkeep

Last checked against `db720adb0aa0d20aee4026a124df8e301d0022b1`.

- [Client](../../../test/helpers.ts) `connect` and `call` drive [Worker](../../../src/app.ts) `handler.fetch` and `route`.
- [Server](../../../src/server.ts) `createServer` passes the workspace to `registerManagementTools`.
- [Management](../../../src/management.ts) covers `apiOrigin`, `bearerToken`, `parseToken`, both delete handlers, `callOptions`, `run`, `boundedApiResponse` and `safeError`.
- [API client](../../../src/kofra-api.ts) `createKofraApi` `empty` routes both deletes through `Core`.
- [SDK operations](../../../content/sdk/operations.ts) `BucketsApi.delete` and `KeysApi.revoke` use [Core.call](../../../content/sdk/core.ts).
- [Private transport](../../../src/private-api.ts) `privateApi` and `openCall` bind the request to its RPC target.

Diff these paths from the recorded commit, including local edits. On a disposable copy,
queue headers before `await openCall` and take the oldest headers when constructing the request.
Require the check to catch the swap. Drop the mutation and rerun. Advance the commit only after
confirming the schedule and assertions still describe the reviewed revision.
