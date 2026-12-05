# Migrate existing data to Kofra

Use Kofra MCP to confirm where your data will land, then use your source provider's migration guide to
copy and verify a small batch before you move the rest.

## Confirm the destination with MCP

In the [Kofra console](https://console.kofra.app), select the workspace that will receive the data and
create an empty destination bucket. Connect your agent to `/mcp` with an API token limited to
`buckets:read` for that bucket. Follow the
[workspace connection instructions](https://mcp.kofra.app/docs/ai-agents.md#workspace-management).

Keep the destination bucket dedicated to the migration. Pause any other writers before the empty
bucket check and keep them paused through pilot verification. The copy can overwrite matching keys.

Ask your agent to call `whoami` and `bucket_get` for the destination bucket. Compare the returned
`workspace_id` and bucket name with the console, and check that `object_count` is zero. Resolve any
mismatch or access error before preparing a transfer.

## Pilot the copy locally

Choose your source in [Switch to Kofra](https://kofra.app/docs/migrate.md) for the provider's setup
and copy commands. Use read access on the source and a separate Kofra S3 access key with a
`read_write` grant for only the destination bucket. That grant also allows object deletion.
Configure both sets of credentials locally and keep them out of agent chat. The MCP token is for
the workspace check.

1. Pick a small source prefix for the pilot. Use the same prefix at the destination and check
   both bucket paths. Review any source download and request charges.
2. Preview the provider guide's `rclone copy` with `--dry-run`. Review the planned objects before
   running the actual copy. Run both commands locally with your S3 credentials.

## Verify the pilot bytes

Run this with the same two prefix paths you used for `rclone copy`. Replace `SOURCE_BUCKET`,
`KOFRA_BUCKET` and `PILOT_PREFIX` with your own values. If you named either rclone remote differently,
use the name from your copy command.

```sh
rclone check --download 'migration-source:SOURCE_BUCKET/PILOT_PREFIX' 'kofra-migration:KOFRA_BUCKET/PILOT_PREFIX'
```

This reads the objects from both providers and compares their contents even if the providers have
no common checksum. It makes no writes. Keep the prefix small because these reads can incur
download or request charges.

Proceed only if the check succeeds and reports at least one matching file. If it finds no files,
choose a source prefix that contains objects and repeat the pilot. If files are missing, differ or
could not be read, fix the paths, copy or access problem and repeat the check before scaling up.

Keep the source available. Before the full copy, [check the destination's current upload capacity](https://mcp.kofra.app/docs/ai-agents.md#read-only-usage-quickstart)
with a `usage:read` token, then follow your provider guide for the full copy, final verification and cutover.
