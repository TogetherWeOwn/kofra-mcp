# Kofra MCP

Kofra MCP serves Kofra's public documentation over MCP and uses a scoped Kofra API token for workspace management. One Cloudflare Worker serves Streamable HTTP on `mcp.kofra.app`, and local clients can run the same server over stdio. The documentation it serves is copied from kofra-api and generated in this repo.

## What makes Kofra MCP special?

Agents use Kofra MCP to learn Kofra and manage a workspace for their users. Here's what we can never compromise on, in order.

### 1. A token never goes anywhere else

The caller's bearer goes only to the Kofra API, and no account data is stored or logged here.

### 2. Answers match the product

The docs it serves are the docs in kofra-api, copied and checked, never rewritten by hand. A tool that changes a workspace does exactly what the API does.

### 3. Small and cheap

One stateless Worker with no database. Keep it that way unless a real need says otherwise.

### 4. Measured

We can't fix what we don't measure. Logs and traces are retained, and an error passes on the Kofra API's request ID when there is one, so the team can look it up.

## A note from Ricky

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most Kofra MCP changes come from AI agents running in T3 Code on a shared machine that also runs other projects' dev servers and agents. Be careful with processes, ports and data that are not yours. When you find a problem, fix its cause instead of working around it, and write code the next agent can read and change safely.

## Terminology

People who connect an MCP client are users; people changing this repo are developers.

- Domain terms (docs endpoint, workspace endpoint, content bundle, copied content, F7, checker): [00_glossary.md](docs/internals/00_glossary.md).

## The ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
1. **Leaking account data into the public server.** Keep the documentation server read-only and free of account data. Preserve its browser origin checks, response sanitisation, and preview indexing policy when changing how it serves docs.
1. **Hand-editing copied content.** Nothing re-checks `content/openapi.json`, `content/errors.json`, `content/docs/errors/` or `content/sdk/` against kofra-api. Change kofra-api and run `node tools/sync-content.mjs`.
1. **Publishing private details.** Keep credentials, production configuration values, private paths, internal references, and personal details out of commits, PRs, review comments, and any files or output published with a change. F7 catches only its deny-list, and it skips `.agents/`, `.claude/`, `.devcontainer/`, `.github/actions/`, `.macroscope/` and `.github/*.td`.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling user-facing work done, walk this list and say which entries applied:

- **Both transports.** The Worker (`src/index.ts`) and stdio (`src/stdio.ts`) serve the same server; check both.
- **Both endpoints.** `/docs` (anonymous) and `/mcp` (bearer) offer different tools.
- **Client setup docs.** `docs/user/` and `content/docs/` tell users how to connect.
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, content sync, and the commands CI runs. Agent-specific rules:

- **Cloudflare:** local commands need no Cloudflare account. Never run `wrangler deploy`, `wrangler rollback` or `tools/release/mcp-release.mjs` yourself. **Merging to `main` deploys production automatically** (`.github/workflows/deploy-production.yml`); there is no staging step. Label a same-repository PR `preview` for a test Worker on `workers.dev`. `.github/workflows/release.yml` only tags versions of what is live.
- **Process lifecycle:** Start dev servers, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop.
- **e2e:** `vp run test:e2e` builds `dist/` and starts its own `wrangler dev`; let it finish before you start another.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp check`, `vp run test`, `vp run test:e2e`, `vp run typecheck`) unless asked—CI owns the full suite.
- Iterate with `vp exec vitest --run <files>` (add `-t "<name>"` for large files) and `vp run typecheck`.
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md).
- Give user-visible user-facing changes one integrated pass in a real client: `test-app` (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Report the requests you made and the responses you saw.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `feat(docs-mcp): add a resource`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: watch the PR with your forge tooling and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

Start with `src/app.ts` (routing, headers and the Origin policy) and `src/server.ts` (MCP tools and resources). `src/index.ts` is the Worker entry, `src/stdio.ts` the local one, `src/management.ts` the workspace tools. Build-time work lives in `tools/`.

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                 | Read first                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| Architecture         | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)     |
| Testing              | [15_testing.md](docs/internals/15_testing.md)                                                                |
| Releases and deploys | [03_release.md](docs/operations/03_release.md), [04_worker_deploys.md](docs/operations/04_worker_deploys.md) |

## Rules and what enforces them

When a mistake repeats, add its rule here and enforce it as high as it goes: architecture, then types, then a lint whose message names the fix, then a test. Drop a row once its mistake can't happen.

| Rule                                                                                      | Enforced by                                                                                           |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Generated content matches `content/` and the generator                                    | `node tools/generate.mjs --check`, in `vp run build` and `check:changed`                              |
| Guide links name a bundled page and heading; backticked field paths exist in the contract | `generate --check`                                                                                    |
| Public files contain no F7 term                                                           | `vp run f7`, in CI and `check:changed`                                                                |
| Workspace output schemas have the SDK response's field names                              | `tsc`, through `parse()` in `src/management.ts`                                                       |
| No `any`; comments of 4 lines or fewer; suppressions give a reason                        | lint: `typescript/no-explicit-any`, `kofra/no-low-value-comments`, `kofra/require-suppression-reason` |
| Unit tests use no wall clock, real-time wait, polling loop or test-in-a-loop              | lint: the `kofra/*` test rules (off in `e2e/`, which drives real processes)                           |
| Origin checks, sanitising, `noindex`, cache headers, bearer forwarding                    | `test/http.test.ts`, `test/hardening.test.ts`, `test/management.test.ts`                              |
| Pinned actions, scoped secrets, main-only deploys, same-repository previews               | `.github/scripts/workflow-policy.test.cjs`                                                            |
| No unused files, exports or dependencies                                                  | `vp run knip:check`                                                                                   |
| Kill only your own PIDs; never deploy; no repo-wide local checks; no detached processes   | Nothing. Prose only.                                                                                  |

## Taste

- Complexity belongs in the build (`tools/`). The Worker stays a thin, stateless MCP handler over a checked content bundle and the Kofra API.
- Inferred types over annotations.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
