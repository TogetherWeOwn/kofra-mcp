# Revoke an API token

```sh
curl -sS -X DELETE 'https://api.kofra.app/v1/tokens/tok_01jd3p5d9v1n6z8r0t2v4x6y8a?dry_run=true' \
  -H "Authorization: Bearer $KOFRA_API_TOKEN"
```

The example sends `dry_run=true`: the answer shows what would change and nothing changes. Remove it to make the change.

Operation `tokens.revoke`: `DELETE /v1/tokens/{token_id}`.

Revokes the token at once; requests made with it are refused from then
on. Members can revoke their own tokens; an Owner or Admin can revoke
any token of the workspace. Revocation is final; the token disappears
from the list, so a second revoke answers `token_not_found`.

Scopes: `tokens:write`.

## Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `token_id` | path | yes | string (TokenId) | The API token ID. |
| `dry_run` | query | no | boolean | When `true`, answer `200` with the plan of what would change, and change nothing. |
| `Idempotency-Key` | header | no | string | Makes a retry safe: the same key and the same request within 24 hours return the first answer. The key is bound to the method, the path, the query and the body of its first request: `dry_run=true` and a request without it (or with `dry_run=false`, which is the same request) are different requests and need different keys. 1 to 255 printable ASCII characters; a UUID is a good choice. |

## Responses

| Status | Description |
|---|---|
| 200 | Dry run. What the revocation would do; nothing was changed. |
| 204 | The token was revoked. |
| 400 | `unknown_field`, `validation_failed` |
| 401 | `token_expired`, `unauthenticated` |
| 403 | `account_unavailable`, `insufficient_scope`, `ip_not_allowed`, `role_forbidden` |
| 404 | `token_not_found` |
| 409 | `idempotency_key_in_use` |
| 422 | `idempotency_key_reused` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `service_unavailable` |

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
