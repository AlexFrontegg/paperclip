# Workload identity issuer

Paperclip can act as a Workload Identity Provider (WIP), as defined by the
[Workload Authorization Grant draft](https://www.ietf.org/archive/id/draft-carleton-workload-authz-grant-02.txt).
Each company has its own issuer and its own ES256 signing keys. An external
authorization server registers the issuer once. After that it can accept
Paperclip-signed grants for that company's agents.

This release publishes the issuer and its keys. Minting grants and using them
for tool connections are planned next. See
[the plan](plans/2026-12-17-workload-authorization-grant.md).

## Enabling

Set a stable public https origin that routes to this Paperclip server:

```sh
PAPERCLIP_WIP_ISSUER_ORIGIN=https://wip.example.com
```

- The value must be a bare https origin: no path, query or credentials. An
  invalid value logs a warning and leaves the feature off.
- Without the setting, the board endpoint reports `enabled: false`, rotation
  returns `409 workload_identity_disabled`, and the public documents return 404.
- Keep this origin unchanged. Every authorization server that trusts a
  company's issuer stores this URL, and a change breaks those registrations.
  It does not have to match the serving origin, but the host must pass this
  instance's hostname checks.

## Issuer and documents

For company `<companyId>`:

| Item | URL |
|---|---|
| Issuer | `<origin>/wip/c/<companyId>` |
| JWK Set | `<origin>/wip/c/<companyId>/jwks.json` |
| Issuer metadata (RFC 8414) | `<origin>/.well-known/oauth-authorization-server/wip/c/<companyId>` |
| Issuer metadata (OIDC-style) | `<origin>/wip/c/<companyId>/.well-known/openid-configuration` |

The draft lets an authorization server read keys from either metadata form, so
both serve the same document: `issuer` and `jwks_uri`. All the documents are
unauthenticated and cacheable for five minutes. They return
404 until the company has a key. They contain only public keys.

## Keys

Keys live in `workload_identity_keys`. The private key is encrypted with the
`local_encrypted` provider, using the same master key as agent identities. A
company has at most one `active` key. The key id is the RFC 7638 JWK
thumbprint.

Rotation creates a new active key. The previous active key becomes `retiring`
and stays published, so grants it already signed still verify. A key that was
already `retiring` becomes `retired` and is no longer published. The first
rotation creates the company's first key.

## API

| Method | Path | Access |
|---|---|---|
| GET | `/api/companies/:companyId/workload-identity` | board with company access |
| POST | `/api/companies/:companyId/workload-identity/keys/rotate` | board with `tools:manage_connections` |

Rotation writes `workload_identity.key_created` or
`workload_identity.key_rotated` to the activity log. The entry carries the key
ids and never the key material.
