# Download an object with a read-only S3 key

Use Kofra MCP to confirm the workspace and bucket, then download an existing object with the AWS CLI.

## Confirm the bucket

Connect your MCP client to `/mcp` with an API token that has `buckets:read` for the target bucket. Follow
the [workspace connection instructions](https://mcp.kofra.app/docs/ai-agents.md#workspace-management).
Ask the agent to call `whoami` with `{}` and `bucket_get` with the bucket name. Check the returned
`workspace_id` and bucket name before proceeding. Keep the token in the client's configuration and out of chat.

## Set up the download profile

In the [Kofra console](https://console.kofra.app), create an S3 access key and select **Read only**
for that bucket. This grant lets the key list and download objects in the bucket. Set up a separate
`kofra-read` profile with the [AWS CLI profile instructions](https://kofra.app/docs/aws-cli#profile),
using `kofra-read` everywhere the instructions use `kofra`. Enter the S3 credentials locally when
prompted. The AWS CLI signs requests with the S3 key. The MCP client uses the API token.

## Find the key and download

If you already have the exact object key, go directly to the download. Otherwise you can list up to
10 matching keys using a known prefix. Replace the bucket and prefix with your own values.

```sh
bucket='YOUR_BUCKET'
prefix='reports/'
aws s3api list-objects-v2 --profile kofra-read --no-cli-pager --no-paginate \
  --bucket "$bucket" --prefix "$prefix" --max-keys 10 --query 'Contents[].Key' --output json
```

If your object is missing from the first page, narrow the prefix and run the listing again.

In a POSIX shell, replace both placeholders below. Use the complete key, including any prefix.
Keep the quotes around the value so the shell preserves spaces in the key.

```sh
bucket='YOUR_BUCKET'
key='reports/YOUR_FILE'
download_dir=$(mktemp -d "${TMPDIR:-/tmp}/kofra-download.XXXXXXXX") &&
  aws s3api get-object --profile kofra-read --no-cli-pager \
    --bucket "$bucket" --key "$key" "$download_dir/object" &&
  printf 'Saved to %s\n' "$download_dir/object"
```

The final line gives the path to the downloaded file. The command creates a new local directory for
each download, so it leaves existing files alone. You can rename the downloaded file to give it its
original name and extension.

## If the download fails

- **`AccessDenied`**. Confirm that `kofra-read` uses the intended S3 key and that its grant covers
  the bucket you checked in MCP.
- **`NoSuchKey`**. Check capitalization and copy the full key from a prefix listing in the same bucket.
- **`SignatureDoesNotMatch`**. Check the profile's key pair, endpoint and region against the
  [AWS CLI setup](https://kofra.app/docs/aws-cli#profile).
