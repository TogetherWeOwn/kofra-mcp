# Release runbook

How Kofra MCP ships. **A merge to `main` changes nothing in production.** A maintainer starts
each deploy by hand (`.github/workflows/deploy-production.yml`, ending in a `deploy / production` commit status). There
is no staging step, reviewer approval, wait timer or exact-SHA input in front of it: required checks and review happen
on the pull request. This page covers that deploy and the release tags in
`.github/workflows/release.yml`. What a deploy itself does is in [04_worker_deploys.md](./04_worker_deploys.md).

## Deploying production

- Start a deploy of the head of `main` once its `Check` is green. Give the commit a `production-` tag of its own, then run
  the workflow on that tag:

  ```sh
  tag=production-$(date -u +%Y%m%d-%H%M%S)
  gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
  gh workflow run deploy-production.yml --ref "$tag"
  ```

  Nothing else starts it. It first runs `.github/scripts/release-gate.sh`, which stops the run when `main` has moved on
  or its `Check` has not passed. Tag the new head and start again then; a re-run keeps the old commit.

- The run then does the rest: build the Worker bundle, upload it, attach the Custom Domain,
  smoke-test the public routes and run the workspace canary. The job has a 15-minute timeout and a
  `kofra-mcp-production` concurrency key that queues, never cancels, a deploy in progress.
- The `production` environment has one protection: it admits only `production-*` tags and no branch, so an old run of `main`
  that GitHub starts late cannot put an earlier version live. No required reviewers, no wait timer.
- The same commands redeploy `main` after a variable or secret change.
- **Rolling back.** Fix forward with a new merge, or revert the bad commit on `main`, and deploy it the same way. For an immediate undo, `wrangler rollback` restores the previous Worker version (see
  [04_worker_deploys.md](./04_worker_deploys.md#watching-and-rolling-back)). After a deploy, watch errors and health.

## Release tags

`release.yml` only names commits on `main`. It deploys nothing, and a version may name a commit that is not live yet.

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

1. Configure `production` for deploys from `production-*` tags and `staging` for the hourly release checker sweep.
   See [Environment setup](./04_worker_deploys.md#environment-setup).
2. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Recovering

- A failed deploy is fixed forward, or started again with the same command once the cause is gone.
- A failed publisher in `release.yml` is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- A failed or cancelled canary leaves a checker Worker; the deploy job's cleanup step removes it, and the hourly sweep catches any it missed.
