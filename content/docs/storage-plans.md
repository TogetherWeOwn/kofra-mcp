# Kofra pricing and paid storage plans

Review your storage options before your first upload.

The [Kofra pricing page](https://kofra.app/pricing) lists pay-as-you-go and prepaid plans
and shows which ones are available.
Kofra requires a paid plan or initial payment before uploading.

## Set up billing for your workspace

Sign in to [Billing in the Kofra console](https://console.kofra.app/billing) and check that
you've selected the workspace you intend to use. If you can't manage billing, ask a workspace
owner to open Billing. When checkout is available, review the plan terms and the amount due
today, then wait for payment confirmation before uploading.

## Check capacity before you upload

Connect your MCP client with a token scoped to `usage:read` using the
[read-only usage quickstart](https://mcp.kofra.app/docs/ai-agents.md#read-only-usage-quickstart).
Call `whoami` with `{}` to verify the workspace, then call `usage_current` with `{}`.

- If `storage_limit_bytes` is a number, subtract `stored_bytes` to see how much storage is
  left. If the planned upload needs more, review your capacity in Billing before proceeding.
  If the API reports an `over_limit.deadline_at` timestamp, writes stop at that time unless
  you reduce usage or raise the limit.
- Compare the upload size with `upload_24h.remaining_bytes` when it is a number. If the upload
  exceeds that amount, check `upload_24h.resets_at` and refresh usage after that time.
- A `null` limit means the snapshot reports no numeric cap for that field. Use `as_of` to
  check when the snapshot was taken and refresh it before a large transfer.

Once Billing confirms payment and the workspace has room, follow
[Upload your first object](https://mcp.kofra.app/docs/first-object.md) to verify a small upload.
