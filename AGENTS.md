# Kofra MCP contributor guidance

Read [README.md](README.md) for the documentation server layout, [CONTRIBUTING.md](CONTRIBUTING.md)
for the PR and content workflow, and [SECURITY.md](SECURITY.md) for private vulnerability reporting.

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

This repository has no deployment workflow. When a protected release workflow exists, run the
exact reviewed build on staging and verify its required checks and smoke tests pass. Resolve
uncertainties that would make recovery unsafe. Before a production data or schema change, take a
fresh backup, verify it by restoring to an isolated temporary copy, and rehearse the rollback there.
Obtain fresh independent approval of the release plan and evidence. Deploy through the protected
workflow, watch health and errors for at least 30 minutes, and roll back promptly if a regression
appears.
