# Testing

## What to test

Keep a test when it pins a trust boundary or a contract a client depends on: origin checks, response sanitisation, `noindex` and cache headers, tool and resource schemas, the bearer forwarding rule, and stale-content detection. A fix that the type system or an existing test already guards needs no new test.

## Outside `vp run test`

`vp run test:e2e` drives a real `wrangler dev` and the stdio bundle. The workflow scripts in `.github/scripts/` have their own tests: `node --test .github/scripts/*.test.cjs` and `python3 -B -m unittest discover -s .github/scripts`. CI runs all of them.
