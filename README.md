# kofra-mcp

Kofra MCP serves public documentation and uses a scoped Kofra API token for workspace management.
The Cloudflare Worker serves Streamable HTTP.
Local clients can run the same server over stdio.

**Status:** production target `https://mcp.kofra.app`, deployed by the `Deploy production` workflow, which a maintainer starts by hand from a tag on the head of `main`.

**Indexing:** `X-Robots-Tag: noindex` on every response (pages, discovery files, MCP answers and errors) is
the authoritative no-index control for the preview. `/robots.txt` also disallows everything, deliberately,
until launch; while it does, compliant crawlers never fetch `/llms.txt` or `/.well-known/mcp.json` either, so
the discovery files only reach clients that are pointed at them. When and how to open indexing at launch is
an open decision.

## What the Worker serves

| Path                    | What it is                                                      |
| ----------------------- | --------------------------------------------------------------- |
| `/docs`                 | Stateless MCP endpoint for public documentation                 |
| `/mcp`                  | Stateless MCP endpoint for workspace management and docs        |
| `/docs/<slug>.md`       | One documentation page as Markdown                              |
| `/llms.txt`             | Markdown links to every page                                    |
| `/.well-known/mcp.json` | MCP discovery for both endpoints on the origin that serves them |
| `/robots.txt`           | `Disallow: /` (pre-launch)                                      |
| `/`                     | A short plain-text index of the above                           |

Anonymous documentation tools:

- `docs_search`: ranked search (BM25) over every page; returns slugs, titles and snippets.
- `docs_read`: one page as Markdown, by slug.

MCP resources: `kofra://docs/<slug>` (every page), `kofra://openapi` (the API contract as JSON) and
`kofra://errors/<code>` (one error catalogue entry each).

## Connect a client

See the [user guide](./docs/user/README.md) for Claude Code, Codex CLI, other Streamable HTTP clients and local stdio.

## Documentation

- [User guide](./docs/user/README.md)
- [Development](./docs/operations/00_development.md)
- [Architecture](./docs/internals/01_architecture.md)
- [Release](./docs/operations/03_release.md) and [Worker deploys](./docs/operations/04_worker_deploys.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/TogetherWeOwn/kofra-mcp/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to TWO Gaming LLC's trademarks, branding, or trade dress, including the **Kofra MCP** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on Kofra MCP's source code:

- **Use your own branding.** Replace the Kofra MCP name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the Kofra MCP name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by TWO Gaming LLC

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of Kofra MCP when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
