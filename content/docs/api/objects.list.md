# List objects

```sh
curl -sS -X GET 'https://api.kofra.app/v1/buckets/backups/objects' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN"
```

Operation `objects.list`: `GET /v1/buckets/{bucket}/objects`.

Lists the objects in a bucket in key order (UTF-8 byte order). With
`delimiter=/`, every key that holds a `/` after `prefix` is rolled up
into `prefixes`, cut after that first `/`, as a folder. A key that ends
in that `/` (a folder marker) is rolled up too, as S3 does. Each page holds at most `limit`
entries in `data` and `prefixes` together. Object data is read through
the S3 endpoint or a presigned URL, never through this API.

Scopes: `objects:read`.

## Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `bucket` | path | yes | string (BucketName) | The bucket name. |
| `prefix` | query | no | string | Return only keys that start with this text, 1 to 1024 bytes of UTF-8. |
| `delimiter` | query | no | string | Roll keys up into `prefixes` at this character. Only `/` is offered. |
| `limit` | query | no | integer | Items per page, 1 to 200. |
| `cursor` | query | no | string (Cursor) | The `next_cursor` from the previous page. Omit for the first page. |

## Responses

| Status | Description |
|---|---|
| 200 | One page of objects. |
| 400 | `invalid_cursor`, `unknown_field`, `validation_failed` |
| 401 | `token_expired`, `unauthenticated` |
| 403 | `account_unavailable`, `bucket_not_allowed`, `insufficient_scope`, `ip_not_allowed`, `role_forbidden` |
| 404 | `bucket_not_found` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `service_unavailable` |

Example `200` body:

```json
{
  "data": [
    {
      "key": "2026/11/19/db.tar.zst",
      "size_bytes": 1073741824,
      "last_modified_at": "2026-11-19T03:00:12Z"
    }
  ],
  "prefixes": [
    "2026/11/19/logs/"
  ],
  "next_cursor": null
}
```

## Error codes

| Code | Status | Retryable | Title |
|---|---|---|---|
| [`account_unavailable`](../errors/account_unavailable.md) | 403 | no | Account is not available |
| [`bucket_not_allowed`](../errors/bucket_not_allowed.md) | 403 | no | Token is limited to other buckets |
| [`bucket_not_found`](../errors/bucket_not_found.md) | 404 | no | Bucket not found |
| [`insufficient_scope`](../errors/insufficient_scope.md) | 403 | no | Token lacks a required scope |
| [`internal_error`](../errors/internal_error.md) | 500 | no | Internal error |
| [`invalid_cursor`](../errors/invalid_cursor.md) | 400 | no | Cursor is not valid |
| [`ip_not_allowed`](../errors/ip_not_allowed.md) | 403 | no | Request address is not allowed for this token |
| [`rate_limited`](../errors/rate_limited.md) | 429 | yes | Too many requests |
| [`role_forbidden`](../errors/role_forbidden.md) | 403 | no | Your role does not allow this |
| [`service_unavailable`](../errors/service_unavailable.md) | 503 | yes | Service is busy |
| [`token_expired`](../errors/token_expired.md) | 401 | no | API token has expired |
| [`unauthenticated`](../errors/unauthenticated.md) | 401 | no | Authentication required |
| [`unknown_field`](../errors/unknown_field.md) | 400 | no | Request has a field the API does not know |
| [`validation_failed`](../errors/validation_failed.md) | 400 | no | Request is not valid |
