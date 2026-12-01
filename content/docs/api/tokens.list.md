# List API tokens

```sh
curl -sS -X GET 'https://api.kofra.app/v1/tokens' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN"
```

Operation `tokens.list`: `GET /v1/tokens`.

Lists API tokens that are not revoked, newest first. An Owner or Admin
sees every token of the workspace; any other member sees only their
own. The token secrets are never returned. `tokens:write` also
allows this operation on non-agent tokens.

Scopes: `tokens:read` or `tokens:write`.

## Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `limit` | query | no | integer | Items per page, 1 to 200. |
| `cursor` | query | no | string (Cursor) | The `next_cursor` from the previous page. Omit for the first page. |

## Responses

| Status | Description |
|---|---|
| 200 | One page of API tokens. |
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
      "id": "tok_01jd3p5d9v1n6z8r0t2v4x6y8a",
      "name": "ci-deploy",
      "scopes": [
        "buckets:read",
        "keys:read"
      ],
      "buckets": [
        "backups"
      ],
      "allowed_ips": [
        "203.0.113.0/24"
      ],
      "agent": false,
      "created_by": "usr_01jd3k9v6q2m8x4t7r5n0b1c3e",
      "created_at": "2026-11-19T10:00:00Z",
      "expires_at": "2027-02-17T10:00:00Z",
      "last_used_at": "2026-11-19T11:30:00Z"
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
