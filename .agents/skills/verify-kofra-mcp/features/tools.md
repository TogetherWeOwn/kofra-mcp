# Check available tools

A user can tell whether a connection offers public docs alone or workspace tools too.

## Sub-features

- `tools-public` lists the documentation tools without a token.
- `tools-workspace` adds management tools when a client supplies a token.

## How to get to it (user POV)

Open the tool list on `/docs`, on `/mcp` with or without a bearer, or in a stdio session with
or without `KOFRA_API_TOKEN`.

## Driving it with verify

Preconditions:

- Use only the fixtures built into the endpoint checks.
- Keep the anonymous lists from `"$verify" doctor`.

Run `"$verify" endpoints` once and compare it with the doctor log.

- **Connect anonymously.** Expect only `docs_search` and `docs_read` on all three connections.
- **Compare tool lists.** Check both HTTP protocol eras. Expect the two public tools on `/docs` and at least `buckets_list` and `docs_read` on the fixture's `/mcp` connection.
- **Restart stdio.** In that same run, require all three stdio cases to pass. Both listing cases include `docs_search`. Only the one with a token lists `whoami`. The third calls `bucket_get` against a mocked API and requires the exact int64 counters.

## Gotchas

The fixture values never authorize a real workspace call. Listing a tool proves visibility only.
Do not send a real token or call the real API to complete this check.
