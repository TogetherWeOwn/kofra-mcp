# Read the audit log

```sh
curl -sS -X GET 'https://api.kofra.app/v1/audit' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN"
```

Operation `audit.list`: `GET /v1/audit`.

Every change made through the API or the console, newest first, and
every attempt refused for lack of permission (scope, role, client
address or bucket limit). A row is written before the change runs;
`outcome: pending` means its result was not recorded. Dry runs are
recorded with `dry_run: true`. Reads are not recorded.

Scopes: `audit:read`.

## Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `actor` | query | no | string (AuditActorId) | Only rows made by this member (`usr_...`) or with this API token (`tok_...`). |
| `operation` | query | no | string (OperationId) | Only rows of this operation, for example `buckets.delete`. |
| `since` | query | no | string (Timestamp) | Only rows at or after this time. |
| `until` | query | no | string (Timestamp) | Only rows before this time. |
| `limit` | query | no | integer | Items per page, 1 to 200. |
| `cursor` | query | no | string (Cursor) | The `next_cursor` from the previous page. Omit for the first page. |

## Responses

| Status | Description |
|---|---|
| 200 | One page of audit rows. |
| 400 | `invalid_cursor`, `unknown_field`, `validation_failed` |
| 401 | `token_expired`, `unauthenticated` |
| 403 | `account_unavailable`, `insufficient_scope`, `ip_not_allowed`, `role_forbidden` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `service_unavailable` |

Example `200` body:

```json
{
  "data": [
    {
      "id": "aud_01jd3q6e0w2p7a9s1u3w5y7z9b",
      "created_at": "2026-11-19T10:00:00Z",
      "actor_type": "token",
      "actor_id": "usr_01jd3k9v6q2m8x4t7r5n0b1c3e",
      "credential_id": "tok_01jd3p5d9v1n6z8r0t2v4x6y8a",
      "operation": "buckets.create",
      "target": "backups",
      "dry_run": false,
      "outcome": "succeeded",
      "status": 201,
      "code": null,
      "request_id": "req_01jd3examplerequestid0000",
      "ip": "203.0.113.7",
      "user_agent": "kofra-cli/1.0.0"
    }
  ],
  "next_cursor": null
}
```

## Error codes

| Code | Status | Retryable | Title |
|---|---|---|---|
| [`account_unavailable`](../errors/account_unavailable.md) | 403 | no | Account is not available |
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
