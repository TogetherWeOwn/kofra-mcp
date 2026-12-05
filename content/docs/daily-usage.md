# Interpret daily workspace usage

After an upload or download, use the Kofra MCP `usage_get` tool to see how much data your workspace
transferred over one or more UTC days. The report covers the whole workspace. To verify a specific
object, [download it and compare its bytes](https://mcp.kofra.app/docs/first-object.md#upload-and-verify-with-the-aws-cli).

## Read the full date range

Use the [workspace connection instructions](https://mcp.kofra.app/docs/ai-agents.md#workspace-management)
with a token that has `usage:read`. Choose the UTC dates that contain the transfer. Both `start_date`
and `end_date` are inclusive. Use the same date for both to check one UTC day.

Keep the same dates and page size and pass each `next_cursor` as `cursor` until `next_cursor` is
`null`. Check which dates are present across all the pages. A missing date means the report returned
no row for that day. Show it as missing instead of filling in zero. Kofra keeps daily rows for 400 days.

## Summarize the values

| Field | How to read it |
|---|---|
| `uploaded_bytes`, `downloaded_bytes` | Bytes transferred in each direction that day. Add the values for the days returned and list any missing dates separately. |
| `peak_stored_bytes` | Highest storage reported that day. Take the largest daily value to find the peak over the reported days. |
| `requests_approx` | Approximate number of requests that day. Label any sum as approximate. |

Each row has a `status`. A `provisional` row can still change. A `final` row is sealed.
An `under_review` row is being checked and may be corrected. Include the dates of any provisional
or under-review rows in the summary, then rerun the same range later if you need settled values.

For example, suppose a three-day range returns two rows. They show uploads of 4 and 6 GiB and
daily storage peaks of 18 and 21 GiB. One row is provisional. Report 10 GiB uploaded and a peak of
21 GiB across the two reported days. Call out the missing date and which date is provisional.

For a current snapshot of stored bytes, upload capacity and download allowance, call `usage_current`
with `{}` using the same token. The [`GET /v1/usage` reference](https://mcp.kofra.app/docs/api/usage.get.md)
describes the response fields.
