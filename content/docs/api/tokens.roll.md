# Roll an API token

```sh
curl -sS -X POST 'https://api.kofra.app/v1/tokens/tok_01jd3p5d9v1n6z8r0t2v4x6y8a/roll' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN"
```

Operation `tokens.roll`: `POST /v1/tokens/{token_id}/roll`.

Replaces one of your unexpired tokens with a token with the same
name, scopes, restrictions and expiry. The old token stops working
when the replacement is issued. Store the new secret when it is
returned. If you use a separate credential to roll, replays with
that credential return `token: null`. If you roll the bearer used
for the request, further requests with it return 401. A bearer caller
must cover all scopes, buckets, addresses and the expiry of the token
being rolled.

Scopes: `tokens:write`.

## Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `token_id` | path | yes | string (TokenId) | The API token ID. |
| `Idempotency-Key` | header | no | string | Makes a retry safe: the same key and the same request within 24 hours return the first answer. The key is bound to the method, the path, the query and the body of its first request: `dry_run=true` and a request without it (or with `dry_run=false`, which is the same request) are different requests and need different keys. 1 to 255 printable ASCII characters; a UUID is a good choice. |

## Responses

| Status | Description |
|---|---|
| 201 | The replacement token was issued. Its secret is shown once. |
| 400 | `unknown_field`, `validation_failed` |
| 401 | `token_expired`, `unauthenticated` |
| 403 | `account_unavailable`, `insufficient_scope`, `ip_not_allowed`, `role_forbidden` |
| 404 | `token_not_found` |
| 409 | `idempotency_key_in_use` |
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
| [`idempotency_key_in_use`](../errors/idempotency_key_in_use.md) | 409 | yes | Same request is still running |
| [`idempotency_key_reused`](../errors/idempotency_key_reused.md) | 422 | no | Idempotency key used with another request |
| [`insufficient_scope`](../errors/insufficient_scope.md) | 403 | no | Token lacks a required scope |
| [`internal_error`](../errors/internal_error.md) | 500 | no | Internal error |
| [`ip_not_allowed`](../errors/ip_not_allowed.md) | 403 | no | Request address is not allowed for this token |
| [`rate_limited`](../errors/rate_limited.md) | 429 | yes | Too many requests |
| [`role_forbidden`](../errors/role_forbidden.md) | 403 | no | Your role does not allow this |
| [`service_unavailable`](../errors/service_unavailable.md) | 503 | yes | Service is busy |
| [`token_expired`](../errors/token_expired.md) | 401 | no | API token has expired |
| [`token_not_found`](../errors/token_not_found.md) | 404 | no | API token not found |
| [`unauthenticated`](../errors/unauthenticated.md) | 401 | no | Authentication required |
| [`unknown_field`](../errors/unknown_field.md) | 400 | no | Request has a field the API does not know |
| [`validation_failed`](../errors/validation_failed.md) | 400 | no | Request is not valid |
