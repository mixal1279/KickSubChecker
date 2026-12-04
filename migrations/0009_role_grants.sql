-- Durable ownership ledger for Discord subscriber roles.
-- This table is an outbox as well as an ownership record: Discord mutations
-- are only attempted after a durable state transition has been committed.
--
-- IMPORTANT:
--   * Only rows created by KickSubChecker may authorize role removal.
--   * Existing Discord roles without a ledger row are treated as manually owned.
--   * A replacement Kick identity must wait until the previous grant is revoked.
--   * Never delete pending_revoke rows after a Discord/API failure.

CREATE TABLE IF NOT EXISTS role_grants (
  grant_id TEXT PRIMARY KEY,
  broadcaster_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  kick_user_id TEXT NOT NULL,
  role_id TEXT NOT NULL,

  status TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  granted_at_ms INTEGER,
  revoked_at_ms INTEGER,

  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_expires_at_ms INTEGER,
  last_error TEXT,

  FOREIGN KEY (broadcaster_id)
    REFERENCES channels(broadcaster_id) ON DELETE RESTRICT,

  CHECK (status IN (
    'pending_grant',
    'active',
    'pending_revoke',
    'revoked',
    'blocked'
  )),
  CHECK (attempt_count >= 0),
  CHECK (
    (status = 'active' AND granted_at_ms IS NOT NULL AND revoked_at_ms IS NULL)
    OR status <> 'active'
  ),
  CHECK (
    (status = 'revoked' AND revoked_at_ms IS NOT NULL)
    OR status <> 'revoked'
  )
);

-- A Discord role is a single physical bit of membership. Do not allow a new
-- identity to receive a second live grant while the previous identity's grant
-- is still active or awaiting revocation.
CREATE UNIQUE INDEX IF NOT EXISTS idx_role_grants_one_live_identity
  ON role_grants (broadcaster_id, guild_id, discord_user_id, role_id)
  WHERE status IN ('pending_grant', 'active', 'pending_revoke');

-- Reconciler queue: due work first, with expired leases eligible for retry.
CREATE INDEX IF NOT EXISTS idx_role_grants_reconcile
  ON role_grants (broadcaster_id, status, next_attempt_at_ms, lease_expires_at_ms);

-- Look up all role ownership records for a Discord member, including history.
CREATE INDEX IF NOT EXISTS idx_role_grants_member
  ON role_grants (broadcaster_id, guild_id, discord_user_id, updated_at_ms DESC);

-- Auditing identity changes and preventing stale grants from being mistaken
-- for grants belonging to a newly linked Kick account.
CREATE INDEX IF NOT EXISTS idx_role_grants_kick_identity
  ON role_grants (broadcaster_id, kick_user_id, status);
