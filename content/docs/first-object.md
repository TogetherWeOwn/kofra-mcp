# Upload your first object

Use Kofra MCP to check your workspace and bucket, then upload and read back a small test file with the AWS CLI.

If you still need to activate paid storage, [compare plans and check workspace capacity](https://mcp.kofra.app/docs/storage-plans.md) first.

After the upload, [interpret your daily workspace usage](https://mcp.kofra.app/docs/daily-usage.md)
to see how Kofra reports transfers and stored bytes.

## Check the bucket with MCP

In the [Kofra console](https://console.kofra.app), select your workspace and create a test bucket. Connect your
agent to `/mcp` using an API token with `buckets:read` for that bucket. Follow the
[workspace connection instructions](https://mcp.kofra.app/docs/ai-agents.md#workspace-management).

Ask the agent to call `whoami` and `bucket_get` for the test bucket. Check the `workspace_id` from `whoami`
and the bucket name from `bucket_get` before uploading. Keep the token in the client's configuration and out of chat.

## Upload and verify with the AWS CLI

In the console, create an S3 access key with read and write access to this bucket. Use that key in the
[`kofra` AWS CLI profile](https://kofra.app/docs/aws-cli#profile). The API token you used for MCP cannot sign
S3 requests. Enter the S3 secret locally when configuring the profile.

Use a recent AWS CLI v2 release. If `put-object` rejects `--if-none-match` as an unknown option, update the
CLI. Replace `YOUR_TEST_BUCKET` with your test bucket name and run this in a POSIX shell. Each run uses a
fresh object key under `onboarding/`.

```sh
bucket='YOUR_TEST_BUCKET'
scratch=$(mktemp -d "${TMPDIR:-/tmp}/kofra-first-object.XXXXXXXX") &&
  key="onboarding/${scratch##*/}.txt" &&
  printf 'Hello from Kofra\n' > "$scratch/upload.txt" &&
  printf 'Bucket: %s\nKey: %s\nLocal directory: %s\n' "$bucket" "$key" "$scratch" &&
  aws s3api put-object --no-cli-pager --profile kofra --bucket "$bucket" --key "$key" \
    --if-none-match '*' --body "$scratch/upload.txt"
```

### Verify or retry the download

Run the next block in the same shell after uploading. If the upload connection dropped before you
saw a result, try this readback against the same key first. If the download fails, fix the error and
rerun this block to check the original object. Running the upload block again creates a fresh key.

If S3 returns `NoSuchKey` after an interrupted upload, retry only the `aws s3api put-object` command
with the same variables, then run the readback again. `--if-none-match '*'` protects an object
that already exists at that key.

If you opened a new shell, set `bucket`, `key` and `scratch` to the bucket, key and local directory
printed by the upload block. Keep the original `upload.txt` in that directory for the comparison.

```sh
aws s3api get-object --no-cli-pager --profile kofra --bucket "${bucket:?Set bucket}" \
  --key "${key:?Set key}" "${scratch:?Set scratch}/download.txt" &&
  cmp "$scratch/upload.txt" "$scratch/download.txt" &&
  printf 'Verified s3://%s/%s\n' "$bucket" "$key"
```

The final line confirms the downloaded bytes match the local file. If S3 returns `AccessDenied`, check that
the `kofra` profile uses the S3 key with read and write access to this bucket. Once you're done, remove the
local files and use the same profile to [delete the test object](https://kofra.app/docs/aws-cli#commands)
at the verified key.

If you're bringing data from another provider, follow
[Migrate existing data to Kofra](https://mcp.kofra.app/docs/migrate-to-kofra.md) to check a destination
bucket and verify a pilot copy.
