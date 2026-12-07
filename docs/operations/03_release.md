# Release runbook

How Kofra MCP ships. **Every merge to `main` deploys production automatically**
(`.github/workflows/deploy-production.yml`, ending in a `deploy / production` commit status). There is no
staging step, reviewer approval, wait timer or exact-SHA input in front of it: the checks that gate a merge are the
required checks and review on the pull request. This page covers that deploy, previews, and the release tags in
`.github/workflows/release.yml`. What a deploy itself does is in [04_worker_deploys.md](./04_worker_deploys.md).

## Deploying production

- Merging to `main` starts `Deploy production`: build the Worker bundle, upload it, attach the Custom Domain,
  smoke-test the public routes and run the workspace canary. The job has a 15-minute timeout and a
  `kofra-mcp-production` concurrency group that queues, never cancels, a deploy in progress.
- The `production` environment has one protection: it admits only `main`. No required reviewers, no wait timer.
- To redeploy `main` after a variable or secret change, run `Deploy production` from the Actions tab (`main` only).
- **Rolling back.** Fix forward with a new merge, or revert the bad commit on `main`; the revert deploys like any
  other merge. For an immediate undo, `wrangler rollback` restores the previous Worker version (see
  [04_worker_deploys.md](./04_worker_deploys.md#watching-and-rolling-back)). After a deploy, watch errors and health.

## PR previews

Instead of a staging deploy, label a same-repository pull request `preview`. `MCP preview` deploys the PR head as the
test Worker `ts-kofra-mcp-pr<number>` on `workers.dev` (never a custom domain), against the staging Kofra API, and runs
the same smoke and canary checks. Each push to the PR redeploys it. Removing the label or closing the PR runs
`Clean up MCP preview`, which deletes the Worker; the hourly `test-site-sweep.yml` is the backstop. A closed PR that
still carries the `preview` label means its teardown failed and the daily retry will redo it.

## Release tags

`release.yml` only records versions of what is already live. It deploys nothing.

| Channel | Trigger                                      | What it produces                                                                                                            |
| ------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A prerelease tagged `vX.Y.Z-nightly.YYYYMMDD.N`. Only when `main` is at least 20 hours and one commit past the last nightly |
| stable  | Manual `stable`, or a pushed `vX.Y.Z` tag    | The latest nightly's commit, tagged `vX.Y.Z`                                                                                |
| preview | Manual only                                  | An untagged draft release for any branch, never published                                                                   |

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work. Agents may start a
release run themselves; it needs no separate approval.

## How a version is decided

The version comes from the tag: the newest stable tag plus one patch, or `0.0.1` for the first. Nothing is committed for a release
and no manifest carries the version, so there is no finalize job: the tag is the version. The deploy stamps the Worker's own
version ID in the `Kofra-MCP-Version` header.

## One-time setup

1. Create the `staging` (used by previews, no protection rules) and `production` (admits only `main`) environments with the secrets
   and the `MCP_HOST` variable listed in [04_worker_deploys.md](./04_worker_deploys.md#environment-setup).
2. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Recovering

- A failed deploy is fixed forward, or re-run from the Actions tab once the cause is gone.
- A failed publisher in `release.yml` is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- A failed or cancelled canary leaves a checker Worker; the deploy job's cleanup step removes it, and the hourly sweep catches any it missed.
