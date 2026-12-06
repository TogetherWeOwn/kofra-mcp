# Testing

## Suites

- `vp run test`: Vitest (`vitest.config.ts`). The Worker is called in-process with the MCP SDK client; no network and no Cloudflare account.
- `vp run test:e2e`: builds the Worker and the stdio bundle, then drives `wrangler dev` and the stdio process with the MCP SDK client over both protocol eras (`e2e/*.test.mjs`).
- `vp run f7` and `vp run f7:build`: the deny-list over tracked files (see [00_development.md](../operations/00_development.md) for the exceptions) and over the built bundle.
- `node --test .github/scripts/*.test.cjs` and `python3 -B -m unittest discover -s .github/scripts`: the repository's own workflow scripts.

## What to test

Keep a test when it pins a trust boundary or a contract a client depends on: origin checks, response sanitisation, `noindex` and cache headers, tool and resource schemas, the bearer forwarding rule, and stale-content detection. A fix that the type system or an existing test already guards needs no new test.
