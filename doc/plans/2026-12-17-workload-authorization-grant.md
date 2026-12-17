# Workload Authorization Grant (WAG): Paperclip as Workload Identity Provider

Status: proposal
Date: 2026-12-17
Spec: [draft-carleton-workload-authz-grant-02](https://www.ietf.org/archive/id/draft-carleton-workload-authz-grant-02.txt)
(individual Informational draft, expires 2027-05-06, "does not describe a shipped or committed design")

## 1. Goal

Let a Paperclip agent obtain an access token from an external OAuth
authorization server (AS) without a per-agent client registration, API key or
user OAuth consent. Paperclip acts as the WAG **Platform** and **Workload
Identity Provider (WIP)**: it signs a short-lived JWT naming the agent, and the
token broker presents it to the AS with the RFC 7523 JWT bearer grant. The AS
administrator registers Paperclip's issuer once.

```text
 Paperclip (platform + WIP)                        External AS        Remote MCP / API
 ┌─────────────────────────────────┐  one-time:   ┌───────────┐
 │ company signing key + JWKS      │─ register ──►│ WIP reg.  │
 │                                 │   issuer     │           │
 │ token broker, per agent run:    │              │           │
 │   mint WAG (typ oauth-wag+jwt)  │─ jwt-bearer ►│ verify    │
 │   presents it server-side       │◄─ AT (no RT)─│           │
 │   inject AT into tool call  ────┼──────────────┼───────────┼──► resource
 └─────────────────────────────────┘              └───────────┘
```

## 2. Non-goals

- Paperclip's public MCP server (`server/src/services/public-mcp/oauth.ts`)
  accepting WAGs from other platforms. That is Phase 4 and needs its own plan.
- Acting on behalf of a user. WAG is workload-only.
- Handing the WAG or the WIP signing key to agent runtimes.
- Proof-of-possession or sender-constrained tokens. The draft leaves these as
  open issues; see section 9.

## 3. Locked decisions

1. **The platform signs, not the agent.** WAGs are signed with a server-held
   WIP key. The per-agent Ed25519 keys (`doc/AGENT-IDENTITY.md`) are given to
   runtimes, so they must not sign WAGs.
2. **Mint and present server-side.** The token broker mints the WAG and calls
   the AS token endpoint. The agent never sees the assertion and cannot choose
   `aud`, `scope` or `resource`.
3. **One issuer per company.** Issuer = `https://<stable-wip-origin>/wip/c/<companyId>`.
   One instance-wide issuer would make an AS that trusts it trust every
   company's agents, which breaks the company-scoping rule (AGENTS.md §5.1).
   Draft §6.3 recommends dedicated issuers per partition.
4. **`sub` is the agent id.** Agent UUIDs are opaque, immutable and never
   reassigned (draft §4). Duplicated or imported agents get new ids, and so new
   subjects.
5. **No refresh tokens.** The broker caches the access token until shortly
   before `exp`, then mints a new WAG.
6. **Gated.** Phase 1 is on only when `PAPERCLIP_WIP_ISSUER_ORIGIN` is set.
   Phase 3 adds an experimental flag that hides the catalog method until it is
   on.

## 4. Protocol profile

### WAG JWT (draft §5.1)

| Field | Value |
|---|---|
| header `typ` | `oauth-wag+jwt` (no other Paperclip JWT may use it) |
| header `alg` / `kid` | `ES256` / current company WIP key id |
| `iss` | company issuer (decision 3) |
| `sub` | agent id |
| `aud` | AS issuer from the connection's stored discovery, single string |
| `iat` / `exp` | now / now + 120 s (draft gives no number; it says "short-lived") |
| `jti` | random 128-bit, base64url |
| `scope` | intersection of the connection's configured scopes and the agent's tool-access grant |
| `nickname` | agent display name, truncated to 64 chars, display only |
| `paperclip_company_id` | company id (informative; the issuer already partitions) |

No `cnf`, `act`, `client_id` or `resource` claims.

### Token request (draft §5)

```http
POST <as token_endpoint>
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
&assertion=<WAG>
&resource=<remote MCP / API URL>
```

No client authentication. Reject a response that contains a `refresh_token`
(log it, do not store it). Cap the cached access-token lifetime at the AS
`expires_in` and at the broker's configured TTL.

### Discovery

Reuse `server/src/services/tool-access/oauth/discovery.ts` (protected-resource
metadata → `authorization_servers` → AS metadata). The method is "supported"
when AS metadata lists `urn:ietf:params:oauth:grant-profile:wag` in
`authorization_grant_profiles_supported` and the jwt-bearer grant in
`grant_types_supported`. If metadata omits both, allow an explicit admin
override, because the draft only says SHOULD.

### Publishing the issuer

- `GET /.well-known/oauth-authorization-server/wip/c/:companyId` (RFC 8414 path
  insertion) and `GET /wip/c/:companyId/.well-known/openid-configuration`
  (OIDC-style append) both return `issuer` and `jwks_uri`. Draft §6.1 accepts
  either form and names no other required fields.
- `GET /wip/c/:companyId/jwks.json` returns the public keys, both current and
  previous during rotation.
- Both endpoints are unauthenticated. They return only public keys and 404
  when the feature is off or the company has no WIP key.

## 5. Changes by layer

Follow AGENTS.md §5.2: keep db, shared, server and UI in sync.

### `packages/db`

- New table `workload_identity_keys`: `id`, `company_id` (FK, cascade),
  `kid`, `algorithm`, `public_jwk`, encrypted private key (same
  `local_encrypted` wrapping as `agent_identity_keys`), `status`
  (`active | retiring | retired`), `created_at`, `retired_at`. Unique on
  (`company_id`, `kid`); at most one `active` per company.
- No per-agent rows (decision 4).
- Export it from `schema/index.ts`, then run `pnpm db:generate`.

### `packages/shared`

- `connectionMethodDefSchema`: add `oauthStrategy: "workload_authorization_grant"`
  (keeps `auth: "oauth"`). Add validation so it requires `transport`
  `mcp_remote` or `rest_api` and `grantKinds` containing `agent`.
- Constants: `WAG_JWT_TYPE`, `WAG_GRANT_PROFILE`, `JWT_BEARER_GRANT_TYPE`.
- Type for the public WIP descriptor (issuer, jwks_uri) that the UI shows.

### `server`

- `services/workload-identity/keys.ts`: create the first key with the board
  rotate route (Phase 2 also creates it on first mint), rotate it, publish the
  JWKS. Use `node:crypto` (`generateKeyPairSync("ec",
  { namedCurve: "P-256" })`, `sign` with `dsaEncoding: "ieee-p1363"`), so no new
  dependency is needed. Add `jose` only if review prefers it.
- `services/workload-identity/mint.ts`: builds and signs the WAG from
  (company, agent, run, connection). Pure apart from key lookup and clock.
- `services/tool-access/token-broker/exchange.ts`: new `wag` protocol branch
  next to `rfc8693`. It uses `guardedRemoteHttpFetch` with the existing
  endpoint policy and maps errors:
  `invalid_grant` → "AS admin must register this Paperclip issuer";
  `invalid_scope` / `invalid_target` → a grant problem shown to the operator.
  It honours the `error_description` and `error_uri` hints from draft §7.
- `token-broker/configuration.ts`: select `wag` when the connection method's
  strategy is WAG; it needs no parent credential.
- Routes: the public issuer metadata and JWKS (section 4), plus a board-only
  `GET /api/companies/:companyId/workload-identity` returning the issuer and
  JWKS URL for setup, and `POST .../keys/rotate` (board-only, needs
  `tools:manage_connections`, activity-logged).
- `cli/src/commands/worktree-lib.ts`: exclude `workload_identity_keys` from dev
  worktree seeds, as `agent_identity_keys` already is.
- Activity log entries: `workload_identity.key_created`, `.key_rotated`,
  `tool_access.wag_exchanged` (no token material).
- Run log: a `tool_access.wag_exchanged` event with connection, AS issuer,
  outcome and error code.

### `ui`

- Connection setup for WAG methods: show the issuer and JWKS URL with copy
  buttons, tell the admin to "register this issuer in your authorization
  server", and add a "Test connection" button that runs one exchange as a
  chosen agent.
- Company settings → Workload identity: issuer, key id, created date,
  rotation.
- Surface exchange errors per the AGENTS.md §9 rule: no silent failures.
- Token-only styling rule: run `pnpm check:token-gates`.

### Docs

- `doc/connections/WORKLOAD-AUTHORIZATION-GRANT.md`: operator guide plus the
  AS-side registration recipe.
- `doc/connections/SECURITY-THREAT-MODEL.md`: add the WIP key and issuer to the
  assets and threats.
- `doc/SPEC-implementation.md`: additive entry for the new connection strategy.

## 6. Issuer origin

The issuer must be a stable https URL. Hosted stacks can change origin
(`server/src/services/cloud-runtime-identity.ts`: `previousOrigin` →
`canonicalOrigin`), and a change breaks every AS registration.

- Use a dedicated `PAPERCLIP_WIP_ISSUER_ORIGIN` setting, separate from the
  serving origin. Cloud sets it to a durable name. Self-hosted operators set it
  explicitly.
- Without that setting the feature stays off.
- For local and localhost instances, the setup screen offers "export JWKS".
  The AS admin pastes the JWK Set directly, as draft §6.1 allows. Rotation then
  needs a manual re-paste, and the screen should say so.

## 7. Security

| Threat | Mitigation |
|---|---|
| Stolen WAG replayed | 120 s lifetime, single `aud`, never leaves the server; `jti` lets the AS reject reuse |
| Agent picks another audience or scope | Broker derives `aud`, `scope` and `resource` from the connection and grant only |
| One company's agents accepted by another company's AS registration | Per-company issuer and key |
| WIP key leak | Encrypted at rest, never sent to runtimes, redacted like agent keys, rotation endpoint |
| AS trusts `nickname` | Documented as display-only; no authorization meaning |
| Origin change breaks trust | Dedicated issuer origin (section 6) |
| Error responses reveal which ASes a company trusts | Log AS error details only to company-scoped activity |

## 8. Phases (one PR each)

```mermaid
gantt
  title WAG rollout
  dateFormat YYYY-MM-DD
  axisFormat %b %d
  section Phase 1
  Keys + JWKS + issuer metadata  :p1, 2027-01-04, 6d
  section Phase 2
  Minter + broker wag branch     :p2, after p1, 7d
  section Phase 3
  Catalog strategy + UI + docs   :p3, after p2, 7d
  section Phase 4
  Public MCP accepts WAG (opt.)  :p4, after p3, 15d
```

1. **Keys and publishing.** Schema and migration, key service, public metadata
   and JWKS routes, board descriptor and rotate routes, feature flag, issuer
   origin config. Tests: JWKS shape, rotation keeps the previous key published,
   404 when disabled, company isolation.
2. **Minting and exchange.** `mint.ts`, the `wag` broker branch, discovery
   check, error mapping, activity and run-log events. Tests: claims and header
   against section 4, signature verifies against the published JWKS, refresh
   token rejected, cache and re-mint on expiry, `aud` cannot be overridden. Add
   a fake AS fixture that implements draft §6.1 validation.
3. **Catalog and UI.** Shared `oauthStrategy`, setup and settings screens,
   test-connection, operator doc, threat model update. Follow
   `doc/connections/CONNECTOR-PLAYBOOK.md`, including live proof against one
   AS we control.
4. **Optional: inbound WAG on public MCP.** WIP registration entity
   (company-scoped, admin-created), JWKS fetching and caching, a principal
   keyed by (WIP issuer, `sub`), a cap on new agents per registration, and a
   policy for what an outside agent may do. Write a separate plan before
   starting.

Effort: phases 1–3 about 2–4 engineer-weeks; phase 4 about 3–5+ weeks.

## 9. Open questions

1. **Live counterparty.** Which AS do we prove against first? A Frontegg-side
   AS we control is the likely candidate. Which vendors accept WAG today is
   unknown and needs checking.
2. **Lifetime.** Is a 120 s WAG lifetime right, or should it align with the
   broker's default 900 s access-token TTL?
3. **Proof of possession.** The draft's open issue (§9) covers sender
   constraints. Should we later bind tokens with DPoP using a broker key?
   Agent keys stay out of it either way.
4. **`actor_token` in RFC 8693.** Should the `rfc8693` broker branch replace
   its unsigned base64 `actor_token` with a signed WAG-style JWT? This is
   adjacent and could be its own PR.
5. **Extra claims.** Should agent role or team claims be added for AS policy
   (draft §6.2)? Not in v1.
6. **Spec churn.** Pin to draft -02 and track later revisions; claim names and
   `typ` may change.
