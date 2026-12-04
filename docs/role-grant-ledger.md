# Role grant ledger — implementation contract

## Current state

This branch contains the `role_grants` schema, D1 claim/finalize/retry methods,
authenticated Worker endpoints, D1-backed role configuration, and the Discord-side
`role-grant-reconciler.cjs`. The legacy runner remains fail-closed and is no longer wired
into the bot entrypoint.

The protocol is implemented but not release-validated: tests have been added, but the
full Node test suite and CI have not run for this PR. Migration `0009` is not applied
to production, and no deploy or merge has been performed. Do not enable this on the
production bot until the release gates below pass.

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
- `blocked`: ownership or identity is ambiguous. This state never authorizes removal and suppresses automatic re-enqueue for the same Kick identity/Discord role; it requires manual review before any reset.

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
- Loss of the bot's local role configuration must not strand confirmed ownership:
  the reconciler skips new grants but continues processing `pending_revoke` jobs
  using the guild and role IDs stored in the ledger. Pending grants remain retryable
  and cannot mutate Discord until a valid local configuration is restored.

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
   that ledger row, then verifies absence. Unknown Member or a deleted role means the
   role is absent. Worker finalizes `revoked` only with the current lease token.
6. A failed/ambiguous add is never adopted as bot-owned. If the role appears after an
   add whose response was not confirmed, the grant becomes `blocked` and the role is
   preserved. This can leave an orphaned role for manual review, intentionally preferring
   a visible orphan over deleting a manually assigned role.

All endpoints must use the existing constant-time `BOT_API_SECRET` authorization.
The Discord user ID in a job is sourced from D1, never trusted from an arbitrary bot
request body. Lease tokens are fencing tokens, not authentication credentials.

## Identity and storage edge cases

- The OAuth callback currently has two storage paths: D1 repository mode and KV fallback.
  The ledger exists only in D1. Role reconciliation must stay disabled in KV mode; the
  KV link path cannot create or revoke D1-owned grants atomically.
- `POST /api/link/unlink` and `/odlacz-konto` now implement self-unlink. The bot
  sends the actor ID from the Discord interaction, and Worker rejects any request where
  `actor_id !== discord_id`. No admin unlink endpoint is exposed; administrator-driven
  unlink requires a separate permissioned flow.
- The current unique index is scoped by broadcaster, guild, Discord user, and role.
  A Discord role is physically shared within a guild. If multiple broadcasters can
  manage the same guild/role, ownership must be reference-counted or globally unique
  across broadcaster IDs before enabling reconciliation. Current deployment must
  explicitly enforce its single-broadcaster assumption.
- D1 `guild_configs` is authoritative. `/config-rola` writes D1 first and updates the bot's
  local cache only after the Worker confirms the write. The ensure endpoint accepts only
  Discord/Kick IDs and derives guild/role from this D1 configuration.
- A role configuration change moves confirmed grants for the old role to
  `pending_revoke` and blocks ambiguous pending grants before saving the new role.
- The configured subscriber role must be dedicated to KickSubChecker. Discord does not
  provide an atomic compare-and-add operation, so a human administrator assigning the
  same role in the tiny interval between the bot's fresh read and its add request cannot
  be distinguished perfectly from the bot's grant. Do not manually assign this role or
  share it with another role manager.

## Release gates

Do not apply migration `0009`, enable the reconciler, merge, or deploy until:

- claim/finalize methods have concurrency and fencing tests, including competing claimers
  and expired leases;
- Worker endpoints reject malformed IDs, wrong methods, stale lease tokens, and
  unauthorized requests;
- bot tests cover manual roles, ambiguous add outcomes, missing members, deleted roles,
  role changes, relink/unlink races, and Discord 429/5xx failures;
- D1 and Discord failure windows are covered, including a crash after Discord add but
  before D1 finalize;
- CI runs against this PR's intended base branch and passes;
- the single-broadcaster/configuration assumptions are enforced in code.
