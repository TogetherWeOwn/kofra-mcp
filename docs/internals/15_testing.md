# Testing

## What to test

Keep a test when it pins a trust boundary or a contract a client depends on: origin checks, response sanitisation, `noindex` and cache headers, tool and resource schemas, the bearer forwarding rule, and stale-content detection. A fix that the type system or an existing test already guards needs no new test.
