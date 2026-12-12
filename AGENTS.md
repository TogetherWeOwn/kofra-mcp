# Kofra MCP

Protect these commitments in order.

1. Send the caller's bearer only to the Kofra API. Never store or log account data. Keep public docs read-only and free of account data. Preserve browser origin checks, sanitisation and preview indexing safeguards.
2. Keep documentation and workspace actions faithful to the Kofra API. Never hand-edit [copied content](docs/internals/00_glossary.md). Change kofra-api and run `node tools/sync-content.mjs <checkout>`. The build cannot verify those copies against upstream.
3. Keep the Worker stateless and put complexity in the build. Add storage only for a demonstrated need.
4. Keep logs and traces useful for support.

Fix the cause with the smallest change that meets the developer's goal. Prevent recurring mistakes through architecture, types, a lint that names the fix, or a test, in that order. Follow explicit developer preferences. Get approval before breaking a conflicting rule.

## Shared machine and production

- Never kill by name, pattern or worktree string. Kill only a PID captured at spawn or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is this worktree.
- Start servers and builds from your own shell. Never detach them unless asked. Stop background tasks through the harness. Let `vp run test:e2e` finish before starting another run.
- Put extra Git worktrees beside this one and remove them when done. Respect other agents' ports, processes and data.
- Never run `wrangler deploy`, `wrangler rollback` or `tools/release/mcp-release.mjs` yourself. **Merging to main deploys production immediately.** For a test Worker, use the `preview` label on a same-repository PR.
- Keep credentials, production configuration, private paths, internal references and personal details out of commits, PRs, reviews and published output. F7 checks only its deny-list and [excludes some files](package.json).
- Read [SECURITY.md](SECURITY.md) before audits or triage. Weigh impact on users when assessing maintainer-only features.

## Verifying

- Run `vp exec vitest --run <files>` for focused checks. Use `-t "<name>"` for large files. Run `vp run check:changed` before pushing.
- Leave repo-wide checks to CI unless asked. This includes `vp check`, `vp run test`, `vp run test:e2e` and `vp run typecheck`.
- Apply the [test keep criteria](docs/internals/15_testing.md) before adding permanent coverage. A reproduction can be enough. Rarely add a standalone file for one fix.
- For user-facing changes, walk the affected flow with `test-app` in a real client. Only the primary agent may start a dev server. Report requests and responses. Say what applied across the Worker and stdio, `/docs` and `/mcp`, and the guides in `docs/user/` and `content/docs/`.

## Documentation

Read the [relevant internal docs and runbooks](docs/README.md#working-on-kofra-mcp) before changing architecture, tests, releases or deploys. Follow the [writing guidance](docs/README.md#writing-docs) for doc changes.

## Pull requests

- Open a PR only when explicitly asked. Keep one PR per request unless asked to split it. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- Use a plain conventional commit title and the [PR template](.github/pull_request_template.md). Upload evidence to GitHub. Never commit PR-only assets.
- Keep plans, research and scratch files outside the worktree. Track maintainer work in the issue or project item and external proposals in Ideas discussions. The merged PR records the implementation.
- When babysitting, watch the PR with forge tooling and end the turn. Never poll or sleep. Verify each bot finding against the source, fix real issues and dismiss false positives with a written reason. Stay quiet without news. Stop when bots are green on the latest commit.
