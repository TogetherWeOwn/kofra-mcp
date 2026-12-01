# Verify your API token

```sh
curl -sS -X GET 'https://api.kofra.app/v1/tokens/verify' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN"
```

Operation `tokens.verify`: `GET /v1/tokens/verify`.

Returns the workspace, effective scopes and restrictions of the
bearer in this request, after normal authentication and IP checks.
Use it to check access without reading or changing workspace data.

Scopes: none beyond a valid bearer token.

## Parameters

None.

## Responses

| Status | Description |
|---|---|
| 200 | The bearer token is valid. |
| 400 | `unknown_field` |
| 401 | `token_expired`, `unauthenticated` |
| 403 | `insufficient_scope`, `ip_not_allowed`, `role_forbidden` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `service_unavailable` |

Example `200` body:

```json
{
  "id": "tok_01jd3p5d9v1n6z8r0t2v4x6y8a",
  "workspace_id": "ws_01jd3k9v6q2m8x4t7r5n0b1c3e",
  "scopes": [
    "buckets:read",
    "keys:read"
  ],
  "buckets": [
    "backups"
  ],
  "allowed_ips": null,
  "agent": false,
  "expires_at": "2027-02-17T10:00:00Z"
}
```

## Error codes

| Code | Status | Retryable | Title |
|---|---|---|---|
| [`insufficient_scope`](../errors/insufficient_scope.md) | 403 | no | Token lacks a required scope |
| [`internal_error`](../errors/internal_error.md) | 500 | no | Internal error |
| [`ip_not_allowed`](../errors/ip_not_allowed.md) | 403 | no | Request address is not allowed for this token |
| [`rate_limited`](../errors/rate_limited.md) | 429 | yes | Too many requests |
| [`role_forbidden`](../errors/role_forbidden.md) | 403 | no | Your role does not allow this |
| [`service_unavailable`](../errors/service_unavailable.md) | 503 | yes | Service is busy |
| [`token_expired`](../errors/token_expired.md) | 401 | no | API token has expired |
| [`unauthenticated`](../errors/unauthenticated.md) | 401 | no | Authentication required |
| [`unknown_field`](../errors/unknown_field.md) | 400 | no | Request has a field the API does not know |
