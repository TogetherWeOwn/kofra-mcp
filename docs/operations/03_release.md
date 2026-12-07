# Release runbook

How Kofra MCP ships. The whole flow lives in `.github/workflows/release.yml`; this page explains the parts a person has to know or set up once. What a deploy itself does is in [04_worker_deploys.md](./04_worker_deploys.md).

## Channels

| Channel | Trigger                                      | What it produces                                                                                                                                                                           |
| ------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A staging deploy, then a prerelease tagged `vX.Y.Z-nightly.YYYYMMDD.N` that carries the deployed Worker bundle. Only when `main` is at least 20 hours and one commit past the last nightly |
| stable  | Manual `stable`                              | The latest nightly's exact commit and bundle, deployed to production and tagged `vX.Y.Z`. Stable never ships a bundle staging has not run                                                  |
| preview | Manual only                                  | An untagged draft release for any branch, never published or deployed                                                                                                                      |

A pushed `vX.Y.Z` tag also starts a stable release, but its production deploy stops: production only takes the bundle a nightly staged, and a pushed tag has none. Use the manual `stable` run.

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work.

Agents may start a release themselves (a manual `nightly`, `stable` or `preview` run of `release.yml`) whenever they are working toward a specific release; it needs no separate approval. The scheduled nightly stays daily at 09:17 UTC.

## How a version is decided

The version comes from the tag: the newest stable tag plus one patch, or `0.0.1` for the first. Nothing is committed for a release and no manifest carries the version, so there is no finalize job: the tag is the version. The deploy stamps it on the Worker, which reports it in the `Kofra-MCP-Version` header.

## One-time setup

1. Create the `staging` and `production` environments with the secrets and the `MCP_HOST` variable listed in [04_worker_deploys.md](./04_worker_deploys.md#environment-setup). `production` admits only `main`.
2. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Cutting a stable release

1. Confirm the latest nightly deployed to staging and its prerelease holds `kofra-mcp-worker.tgz`.
2. Run the workflow with channel `stable`.
3. Watch `Deploy to production` and `release`, then watch production for 30 minutes.

## Recovering

- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- A failed or cancelled canary leaves a checker Worker; the deploy job's cleanup step removes it, and the hourly sweep catches any it missed.
- To roll back a deploy, follow [04_worker_deploys.md](./04_worker_deploys.md#watching-and-rolling-back).
