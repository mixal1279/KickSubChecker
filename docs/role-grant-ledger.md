# Role grant ledger — implementation contract

## Current state

This branch contains the initial `role_grants` schema and identity-transition writes in
`d1-repository.js`. It does **not** yet contain the claim/finalize repository methods,
Worker endpoints, or Discord reconciler.

The legacy bot role runner is deliberately fail-closed on this branch: it performs no
role additions or removals until the durable protocol is connected. This avoids creating
untracked grants and, critically, avoids removing roles that may have been assigned
manually. Do not deploy this branch as a functioning role-sync release.

## Authority and invariants

- D1 is the durable source of truth for bot-owned role grants and pending work.
- Discord is the external state to reconcile, not the ownership database.
- A role without a matching, confirmed `active` ledger row is not owned by the bot.
- Never remove a role because a subscription is inactive alone.
- `unknown`, API errors, stale identity snapshots, and expired leases never authorize
  a role removal.
- Only a `pending_revoke` row created from a previously confirmed `active` grant can
  authorize removal.
- Every Discord mutation must be preceded by a durable D1 intent and fenced by a
  current lease token.
- A stale worker/bot process must not be able to finalize a job after another process
  has acquired its lease.

## State machine

- `pending_grant`: durable intent exists; no ownership has yet been confirmed.
- `active`: Discord add was confirmed and the ledger records bot ownership.
- `pending_revoke`: a previously active grant must be removed; retry until Discord
  confirms absence.
- `revoked`: Discord confirms the role is absent; historical ownership is retained.
- `blocked`: ownership or identity is ambiguous. This state never authorizes removal.

Allowed operational transitions:

- `pending_grant -> active`: only after successful Discord add and a fenced D1
  finalize that also rechecks the current Kick link and subscription.
- `pending_grant -> blocked`: role already exists before a confirmed grant, or an
  earlier add may have succeeded but its result was lost. Preserve the role.
- `active -> pending_revoke`: transactionally on unlink, relink to another Kick ID,
  or confirmed subscription expiry.
- `pending_revoke -> revoked`: Discord confirms the role is absent (including a
  confirmed Unknown Member).
- `pending_revoke` remains pending on transient Discord/D1 failures.
- A revoked grant is historical evidence; a new grant requires a new row.

## Required Worker/Bot protocol

1. Worker validates the configured broadcaster, guild, role, current Discord↔Kick link,
   and authoritative subscription state. It creates a `pending_grant` intent in D1.
2. Bot claims due jobs through a Bearer-authenticated endpoint. Claiming is atomic and
   assigns a random lease token plus expiry. Expired leases may be reclaimed.
3. Bot fetches the member fresh from Discord. For `pending_grant`, if the role already
   exists, report ambiguity and transition to `blocked`; do not adopt or remove it.
   If absent, add it.
4. Bot reports the result with grant ID and lease token. Worker accepts it only if the
   lease is still current, rechecks the link and subscription, and commits `active`
   or `pending_revoke` as appropriate.
5. For `pending_revoke`, bot fetches fresh member state, removes only the role named by
   that ledger row, then verifies absence. Unknown Member means the role is absent.
   Worker finalizes `revoked` only with the current lease token.
6. On timeout, bot must perform a fresh REST read. If the result remains ambiguous,
   leave the job retryable; never guess ownership.

All endpoints must use the existing constant-time `BOT_API_SECRET` authorization.
The Discord user ID in a job is sourced from D1, never trusted from an arbitrary bot
request body. Lease tokens are fencing tokens, not authentication credentials.

## Identity and storage edge cases

- The OAuth callback currently has two storage paths: D1 repository mode and KV fallback.
  The ledger exists only in D1. Role reconciliation must stay disabled in KV mode; the
  KV link path cannot create or revoke D1-owned grants atomically.
- `odlaczKonto()` currently exists as a repository method, but there is no public
  self-unlink endpoint/Discord command yet. A future endpoint must derive the actor ID
  from the authenticated Discord interaction and enforce self-unlink, or use a separate
  admin authorization path.
- The current unique index is scoped by broadcaster, guild, Discord user, and role.
  A Discord role is physically shared within a guild. If multiple broadcasters can
  manage the same guild/role, ownership must be reference-counted or globally unique
  across broadcaster IDs before enabling reconciliation. Current deployment must
  explicitly enforce its single-broadcaster assumption.
- The bot stores guild/role configuration locally while D1 also has `guild_configs`.
  Before reconciliation, define one authoritative configuration source and reject
  mismatches rather than silently syncing a different role.
- Changing the configured role must not silently transfer ownership from the old role
  to the new one. Existing active grants for the old role need an explicit revoke
  lifecycle, and new grants need separate intents.

## Release gates

Do not apply migration `0009`, enable the reconciler, merge, or deploy until:

- claim/finalize methods have concurrency and fencing tests;
- Worker endpoints reject malformed IDs, wrong methods, stale lease tokens, and
  unauthorized requests;
- bot tests cover manual roles, ambiguous add timeouts, missing members, role changes,
  relink/unlink races, and Discord 429/5xx failures;
- D1 and Discord failure windows are covered, including a crash after Discord add but
  before D1 finalize;
- CI runs against this PR's intended base branch and passes;
- the single-broadcaster/configuration assumptions are enforced in code.
