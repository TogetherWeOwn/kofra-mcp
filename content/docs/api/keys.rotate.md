# Create a replacement access key

```sh
curl -sS -X POST 'https://api.kofra.app/v1/keys/KF7Q2M8X4T7R5N0B/rotate' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN"
```

Operation `keys.rotate`: `POST /v1/keys/{key_id}/rotate`.

Issues a new S3 access key with the source key's current grants. Update
your clients with the new key, then revoke the source key. Both keys
count toward the active key limit. The new secret is returned once;
idempotent replays return `secret_access_key: null`.

A token must cover every bucket in the source key's grants. A key
with any `read_write` grant requires confirmation in the console.
Tokens restricted by IP cannot issue replacements. If the source key
has no remaining grants, create a new key with explicit grants.

Scopes: `keys:write`.

## Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `key_id` | path | yes | string (AccessKeyId) | The access key ID. |
| `Idempotency-Key` | header | no | string | Makes a retry safe: the same key and the same request within 24 hours return the first answer. The key is bound to the method, the path, the query and the body of its first request: `dry_run=true` and a request without it (or with `dry_run=false`, which is the same request) are different requests and need different keys. 1 to 255 printable ASCII characters; a UUID is a good choice. |

## Responses

| Status | Description |
|---|---|
| 201 | The replacement key was created. Its secret is shown once. |
| 400 | `unknown_field`, `validation_failed` |
| 401 | `token_expired`, `unauthenticated` |
| 403 | `account_read_only`, `account_unavailable`, `confirmation_required`, `insufficient_scope`, `ip_not_allowed`, `role_forbidden` |
| 404 | `bucket_not_found`, `key_not_found` |
| 409 | `idempotency_key_in_use`, `key_limit_reached` |
| 422 | `idempotency_key_reused` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `service_unavailable` |

Example `201` body:

```json
{
  "id": "KF7Q2M8X4T7R5N0B",
  "name": "nightly-backup",
  "grants": [
    {
      "bucket": "backups",
      "access": "read_write"
    }
  ],
  "created_at": "2026-11-19T10:00:00Z",
  "last_used_at": null,
  "secret_access_key": "EXAMPLEsecretEXAMPLEsecretEXAMPLE0000000",
  "s3_endpoint": "https://s3.kofra.io"
}
```

## Error codes

| Code | Status | Retryable | Title |
|---|---|---|---|
| [`account_read_only`](../errors/account_read_only.md) | 403 | no | Account is read-only |
| [`account_unavailable`](../errors/account_unavailable.md) | 403 | no | Account is not available |
| [`bucket_not_found`](../errors/bucket_not_found.md) | 404 | no | Bucket not found |
| [`confirmation_required`](../errors/confirmation_required.md) | 403 | no | A person must confirm this in the console |
| [`idempotency_key_in_use`](../errors/idempotency_key_in_use.md) | 409 | yes | Same request is still running |
| [`idempotency_key_reused`](../errors/idempotency_key_reused.md) | 422 | no | Idempotency key used with another request |
| [`insufficient_scope`](../errors/insufficient_scope.md) | 403 | no | Token lacks a required scope |
| [`internal_error`](../errors/internal_error.md) | 500 | no | Internal error |
| [`ip_not_allowed`](../errors/ip_not_allowed.md) | 403 | no | Request address is not allowed for this token |
| [`key_limit_reached`](../errors/key_limit_reached.md) | 409 | no | Too many active access keys |
| [`key_not_found`](../errors/key_not_found.md) | 404 | no | Access key not found |
| [`rate_limited`](../errors/rate_limited.md) | 429 | yes | Too many requests |
| [`role_forbidden`](../errors/role_forbidden.md) | 403 | no | Your role does not allow this |
| [`service_unavailable`](../errors/service_unavailable.md) | 503 | yes | Service is busy |
| [`token_expired`](../errors/token_expired.md) | 401 | no | API token has expired |
| [`unauthenticated`](../errors/unauthenticated.md) | 401 | no | Authentication required |
| [`unknown_field`](../errors/unknown_field.md) | 400 | no | Request has a field the API does not know |
| [`validation_failed`](../errors/validation_failed.md) | 400 | no | Request is not valid |
