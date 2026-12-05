# Kofra MCP contributor guidance

Read [README.md](README.md) for the documentation server layout, [CONTRIBUTING.md](CONTRIBUTING.md)
for the PR and content workflow, and [SECURITY.md](SECURITY.md) for private vulnerability reporting.

## Production facts

Ground truth for measuring, optimizing or changing infra in this repo. Read this before any climb, cost/perf work or deploy change. Each fact cites the file and line on `main` it comes from; `t3-prodfacts` (server, hourly + before every climb/codepass) fails when a cited snippet no longer matches. If you change a cited config, update the fact in the same PR.

- **Hosting/runtime:** one Cloudflare Worker (stateless MCP over Streamable HTTP via agents/mcp createMcpHandler). [`wrangler.jsonc:5`] `"name": "kofra-mcp-docs"` [`wrangler.jsonc:6`] `"main": "src/index.ts"` [`src/app.ts:5`] `import { createMcpHandler } from 'agents/mcp/server';`
- **Databases:** none; docs are compiled into the Worker as a text module. [`wrangler.jsonc`] !`d1_databases` [`wrangler.jsonc`] !`hyperdrive`
- **Bindings:** a Worker Loader for private API calls and version metadata, with no KV/R2/DO/queues/services. [`wrangler.jsonc:15`] `"worker_loaders": [{ "binding": "PRIVATE_API" }]` [`wrangler.jsonc:16`] `"version_metadata": { "binding": "CF_VERSION_METADATA" }` [`wrangler.jsonc`] !`kv_namespaces` [`wrangler.jsonc`] !`r2_buckets` [`wrangler.jsonc`] !`durable_objects` [`wrangler.jsonc`] !`queues` [`wrangler.jsonc`] !`services`
- **Content bundle:** generated/content.json is the only data, loaded as Text. [`wrangler.jsonc:14`] `"globs": ["**/generated/content.json"]`
- **Exposure:** the production MCP Worker serves mcp.kofra.app; releases turn its workers.dev and per-version previews off. A temporary checker uses a signed workers.dev trigger and a private service binding. [`tools/release/mcp-release.mjs:32`] `const PRODUCTION_HOST = 'mcp.kofra.app';` [`tools/release/mcp-release.mjs:85`] `workers_dev: false,` [`tools/release/mcp-release.mjs:86`] `preview_urls: false,` [`tools/release/checker.mjs:45`] `type: 'service',` [`wrangler.jsonc`] !`"route"` [`wrangler.jsonc`] !`"routes"`
- **Deploy path:** manual protected release workflow on main: staging first, then production promotes the same CI-built bundle. [`.github/workflows/release.yml:8`] `workflow_dispatch:` [`.github/workflows/release.yml:83`] `name: worker-dist` [`.github/workflows/release.yml:104`] `environment: ${{ inputs.target }}` [`package.json:16`] `wrangler deploy --dry-run --outdir dist` [`.github/workflows/ci.yml`] !`environment:`
- **Environments:** GitHub `staging` (Worker kofra-mcp-docs-staging, staging Kofra API) and `production` (kofra-mcp-docs, api.kofra.app); none in wrangler config. [`README.md:7`] `**Status:** production target` [`tools/release/mcp-release.mjs:35`] `staging: { worker: 'kofra-mcp-docs-staging', api: 'https://api-staging.kofra.app' }` [`wrangler.jsonc`] !`"env`
- **Costs:** Workers and Dynamic Workers usage, with retained Logs and sampled Traces. [`wrangler.jsonc:21`] `"logs": { "enabled": true, "invocation_logs": false, "persist": true }` [`wrangler.jsonc:22`] `"traces": { "enabled": true, "head_sampling_rate": 0.1, "persist": true }`

## Work in this repository

- Keep the public documentation server read-only and free of account data. Preserve its browser
  origin checks, response sanitisation, and preview indexing policy when changing how it serves docs.
- Update the source of copied or generated content and use the sync and generation commands in the
  README. Run `pnpm run f7` when changing public text or content.
- Use Node 24 and the pinned pnpm version. For automated contributions, use the commands in
  [CONTRIBUTING.md](CONTRIBUTING.md) for focused local checks and run the full suites in CI.
  Report the checks you actually ran in the PR template and Attestation.
- Keep credentials, production configuration values, private paths, internal references, and personal
  details out of commits, PRs, review comments, and any files or output published with a change.

## Review and merge

Open a PR against `main` with a Conventional Commits title. Apply these review tiers to the exact
head under review.

| Tier | Changes                                                                                                                                                 | Independent review before merge                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| T2   | Ordinary documentation                                                                                                                                  | Self-check                                                                              |
| T1   | Standard code and sensitive contributor or CI files, including `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `REVIEW.md`, `.claude/**`, and `.github/**` | One fresh-context cross-model review                                                    |
| T0   | Critical changes such as authentication, grants, crypto, concurrency, data durability, migrations, secrets, or production deployment configuration      | Two fresh-context cross-model reviews in parallel, one general and one security-focused |

Use GPT-6.2 Sol at high effort for routine implementation and Claude Opus 5.5 at medium effort for
independent reviews. Use high effort for production release reviews and T0 security reviews that
warrant it. Select the model and effort in the task runner and keep harness configuration free of
model overrides. Cap effort at high unless the task justifies extra-high effort.

Squash-merge only after `ci-ok`, `gitleaks`, CodeQL, and the organisation's `pr-standards` workflow
pass and all review threads are resolved. Keep branch protections and required checks in force.

## Production releases

Release with `.github/workflows/release.yml` only (see the README's Deployment section). Run the
exact reviewed build on staging and verify its required checks and smoke tests pass. Resolve
uncertainties that would make recovery unsafe. Before a production data or schema change, take a
fresh backup, verify it by restoring to an isolated temporary copy, and rehearse the rollback there.
Obtain fresh independent approval of the release plan and evidence. Deploy through the protected
workflow, watch health and errors for at least 30 minutes, and roll back promptly if a regression
appears.
