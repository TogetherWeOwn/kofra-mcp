# Create an API token

```sh
curl -sS -X POST 'https://api.kofra.app/v1/tokens' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"ci-deploy","scopes":["buckets:read","keys:read"],"buckets":["backups"],"allowed_ips":["203.0.113.0/24"],"expires_in_days":90,"agent":false}'
```

Operation `tokens.create`: `POST /v1/tokens`.

Creates an API token for the member who makes the request. The token
is in this response only; store it at once. A replay of the same
request with the same `Idempotency-Key` returns the token with
`token: null`: revoke that token and create a new one if it was lost.

A token can never hold more than the credential that creates it: every
scope must be one the caller holds (`insufficient_scope` otherwise),
a bucket list must lie inside the caller's (`bucket_not_allowed`), an
address list inside the caller's (`ip_not_allowed`), and the expiry
must not be later than the caller's (without `expires_in_days`, the
token gets 90 days or the caller's remaining life, whichever is
shorter). A token marked `agent` cannot create or revoke tokens, and
cannot be given `tokens:write`. The token's permission is also limited
by the member's role at every request.

Scopes: `tokens:write`.

## Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `Idempotency-Key` | header | no | string | Makes a retry safe: the same key and the same request within 24 hours return the first answer. The key is bound to the method, the path, the query and the body of its first request: `dry_run=true` and a request without it (or with `dry_run=false`, which is the same request) are different requests and need different keys. 1 to 255 printable ASCII characters; a UUID is a good choice. |

## Request body

`application/json`, required: object (ApiTokenCreate).

```json
{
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
  "expires_in_days": 90,
  "agent": false
}
```

## Responses

| Status | Description |
|---|---|
| 201 | The token was created. It is shown once. |
| 400 | `unknown_field`, `validation_failed` |
| 401 | `token_expired`, `unauthenticated` |
| 403 | `account_unavailable`, `bucket_not_allowed`, `insufficient_scope`, `ip_not_allowed`, `role_forbidden` |
| 409 | `idempotency_key_in_use` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` |
| 422 | `idempotency_key_reused` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `service_unavailable` |

Example `201` body:

```json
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
  "last_used_at": null,
  "token": "kofra_tok_01jd3p5d9v1n6z8r0t2v4x6y8a_EXAMPLEtokenEXAMPLEtokenEXAMPLEtoken00000000"
}
```

## Error codes

| Code | Status | Retryable | Title |
|---|---|---|---|
| [`account_unavailable`](../errors/account_unavailable.md) | 403 | no | Account is not available |
| [`bucket_not_allowed`](../errors/bucket_not_allowed.md) | 403 | no | Token is limited to other buckets |
| [`idempotency_key_in_use`](../errors/idempotency_key_in_use.md) | 409 | yes | Same request is still running |
| [`idempotency_key_reused`](../errors/idempotency_key_reused.md) | 422 | no | Idempotency key used with another request |
| [`insufficient_scope`](../errors/insufficient_scope.md) | 403 | no | Token lacks a required scope |
| [`internal_error`](../errors/internal_error.md) | 500 | no | Internal error |
| [`ip_not_allowed`](../errors/ip_not_allowed.md) | 403 | no | Request address is not allowed for this token |
| [`payload_too_large`](../errors/payload_too_large.md) | 413 | no | Request body is too large |
| [`rate_limited`](../errors/rate_limited.md) | 429 | yes | Too many requests |
| [`role_forbidden`](../errors/role_forbidden.md) | 403 | no | Your role does not allow this |
| [`service_unavailable`](../errors/service_unavailable.md) | 503 | yes | Service is busy |
| [`token_expired`](../errors/token_expired.md) | 401 | no | API token has expired |
| [`unauthenticated`](../errors/unauthenticated.md) | 401 | no | Authentication required |
| [`unknown_field`](../errors/unknown_field.md) | 400 | no | Request has a field the API does not know |
| [`unsupported_media_type`](../errors/unsupported_media_type.md) | 415 | no | Body must be JSON |
| [`validation_failed`](../errors/validation_failed.md) | 400 | no | Request is not valid |
