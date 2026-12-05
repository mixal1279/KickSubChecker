-- Durable Discord role reconciliation queue.
-- A grant is scoped to one Kick broadcaster, Discord guild/user, Kick identity and role.
-- Keep revoked rows: they are the durable proof that a role removal was required/completed.
CREATE TABLE IF NOT EXISTS role_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broadcaster_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  kick_user_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_grant',
  desired_state TEXT NOT NULL,
  operation_generation INTEGER NOT NULL DEFAULT 1,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  granted_at_ms INTEGER,
  revoked_at_ms INTEGER,
  lease_token TEXT,
  lease_expires_at_ms INTEGER,
  FOREIGN KEY (broadcaster_id) REFERENCES channels(broadcaster_id) ON DELETE RESTRICT,
  CHECK (status IN ('pending_grant', 'granted', 'pending_revoke', 'revoked', 'retry', 'failed')),
  CHECK (desired_state IN ('grant', 'revoke')),
  CHECK (operation_generation > 0),
  CHECK (attempt_count >= 0),
  CHECK (next_retry_at_ms >= 0),
  CHECK (length(guild_id) BETWEEN 1 AND 32),
  CHECK (length(discord_user_id) BETWEEN 1 AND 32),
  CHECK (length(kick_user_id) BETWEEN 1 AND 32),
  CHECK (length(role_id) BETWEEN 1 AND 32),
  UNIQUE (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id)
);

-- Queue scans only due work, ordered by next_retry_at_ms and stable row id.
CREATE INDEX IF NOT EXISTS idx_role_grants_due
  ON role_grants (status, next_retry_at_ms, id)
  WHERE status IN ('pending_grant', 'pending_revoke', 'retry');

-- Prevent cross-server/user confusion and support reconciliation by Discord member.
CREATE INDEX IF NOT EXISTS idx_role_grants_member
  ON role_grants (broadcaster_id, guild_id, discord_user_id, role_id);

-- Relink/unlink lookup by stable Kick identity, never by display name.
CREATE INDEX IF NOT EXISTS idx_role_grants_kick_identity
  ON role_grants (broadcaster_id, kick_user_id, guild_id);

-- Expired leases are recoverable after a bot/worker restart.
CREATE INDEX IF NOT EXISTS idx_role_grants_lease
  ON role_grants (status, lease_expires_at_ms)
  WHERE lease_token IS NOT NULL;
