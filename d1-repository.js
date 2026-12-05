const ID_RE = /^[0-9]{1,32}$/;
const USERNAME_RE = /^[a-zA-Z0-9_-]{1,25}$/;
const SOURCE_TYPES = new Set([
  'channel.subscription.new',
  'channel.subscription.renewal',
  'channel.subscription.gifts',
  'gift',
  'new',
  'renewal',
  'admin',
]);
const MIGRATION_SOURCE_TYPES = new Set([...SOURCE_TYPES, 'legacy_unknown']);
const SOURCE_ALIASES = new Map([
  ['gift', 'channel.subscription.gifts'],
  ['new', 'channel.subscription.new'],
  ['renewal', 'channel.subscription.renewal'],
]);

function normalizujSource(source) {
  const value = typeof source === 'string' ? source.trim().toLowerCase() : '';
  if (!value) return 'legacy_unknown';
  if (!MIGRATION_SOURCE_TYPES.has(value)) return 'legacy_unknown';
  return SOURCE_ALIASES.get(value) || value;
}

function wymagajD1(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
    throw new TypeError('Nieprawidłowe binding D1.');
  }
}

function wymagajId(value, label) {
  const id = String(value ?? '');
  if (!ID_RE.test(id)) throw new TypeError(`Nieprawidłowy ${label}.`);
  return id;
}

function normalizujNick(value) {
  if (typeof value !== 'string') throw new TypeError('Nieprawidłowy nick Kick.');
  const nick = value.trim();
  if (!USERNAME_RE.test(nick)) throw new TypeError('Nieprawidłowy nick Kick.');
  return nick;
}

function sprawdzWynik(result, label) {
  if (result?.success === false) throw new Error(`${label}: ${result.error || 'błąd D1'}`);
  return result;
}

function przygotujAudyt(db, dane) {
  return db.prepare(`
    INSERT INTO audit_log
      (broadcaster_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    dane.broadcasterId,
    dane.actorType || 'system',
    dane.actorId || null,
    dane.action,
    dane.targetType || null,
    dane.targetId || null,
    JSON.stringify(dane.metadata || {}),
    Date.now(),
  );
}

export function utworzRepozytoriumD1(db) {
  wymagajD1(db);

  return {
    async zapiszKanal({ broadcasterId, username }) {
      const id = wymagajId(broadcasterId, 'ID kanału Kick');
      const nick = normalizujNick(username);
      const teraz = Date.now();
      const wynik = await db.prepare(`
        INSERT INTO channels (broadcaster_id, broadcaster_username, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(broadcaster_id) DO UPDATE SET
          broadcaster_username = excluded.broadcaster_username,
          updated_at_ms = excluded.updated_at_ms
        WHERE channels.broadcaster_username IS NOT excluded.broadcaster_username
      `).bind(id, nick, teraz, teraz).run();
      sprawdzWynik(wynik, 'Zapis kanału');
    },

    async ustawRole({ broadcasterId, guildId, roleId, actorId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const guild = wymagajId(guildId, 'ID serwera Discord');
      const role = wymagajId(roleId, 'ID roli Discord');
      const actor = actorId == null ? null : wymagajId(actorId, 'ID administratora');
      const teraz = Date.now();
      const wynik = await db.batch([
        // Zachowaj poprzednią rolę jako osobne zadania revoke przed zmianą konfiguracji.
        db.prepare(`
          INSERT INTO role_grants
            (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
             status, desired_state, operation_generation, attempt_count, next_retry_at_ms,
             created_at_ms, updated_at_ms)
          SELECT al.broadcaster_id, gc.guild_id, al.discord_user_id, al.kick_user_id,
                 gc.subscriber_role_id, 'pending_revoke', 'revoke', 1, 0, 0, ?, ?
          FROM account_links al
          JOIN guild_configs gc ON gc.broadcaster_id = al.broadcaster_id
          WHERE al.broadcaster_id = ? AND gc.guild_id = ? AND gc.subscriber_role_id <> ?
          ON CONFLICT(broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id)
          DO UPDATE SET status = 'pending_revoke', desired_state = 'revoke',
            operation_generation = role_grants.operation_generation + 1,
            attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
            lease_token = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_token ELSE NULL END,
            lease_expires_at_ms = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_expires_at_ms ELSE NULL END,
            updated_at_ms = excluded.updated_at_ms
        `).bind(teraz, teraz, kanal, guild, role, teraz, teraz),
        db.prepare(`
          INSERT INTO guild_configs
            (broadcaster_id, guild_id, subscriber_role_id, configured_by_discord_id, created_at_ms, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(broadcaster_id, guild_id) DO UPDATE SET
            subscriber_role_id = excluded.subscriber_role_id,
            configured_by_discord_id = excluded.configured_by_discord_id,
            updated_at_ms = excluded.updated_at_ms
        `).bind(kanal, guild, role, actor, teraz, teraz),
        // Nowa rola dostaje grant wyłącznie przy potwierdzonej aktywnej subskrypcji.
        db.prepare(`
          INSERT INTO role_grants
            (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
             status, desired_state, operation_generation, attempt_count, next_retry_at_ms,
             created_at_ms, updated_at_ms)
          SELECT al.broadcaster_id, gc.guild_id, al.discord_user_id, al.kick_user_id,
                 gc.subscriber_role_id, 'pending_grant', 'grant', 1, 0, 0, ?, ?
          FROM account_links al
          JOIN guild_configs gc ON gc.broadcaster_id = al.broadcaster_id
          WHERE al.broadcaster_id = ? AND gc.guild_id = ?
            AND EXISTS (
              SELECT 1 FROM subscriptions sub
              WHERE sub.broadcaster_id = al.broadcaster_id
                AND sub.kick_user_id = al.kick_user_id
                AND sub.expires_at_ms > ?
                AND sub.source IN (
                  'channel.subscription.new', 'channel.subscription.renewal',
                  'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
                )
            )
          ON CONFLICT(broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id)
          DO UPDATE SET status = 'pending_grant', desired_state = 'grant',
            operation_generation = role_grants.operation_generation + 1,
            attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
            lease_token = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_token ELSE NULL END,
            lease_expires_at_ms = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_expires_at_ms ELSE NULL END,
            updated_at_ms = excluded.updated_at_ms
          WHERE role_grants.desired_state IS NOT excluded.desired_state
        `).bind(teraz, teraz, kanal, guild, teraz, teraz, teraz),
        przygotujAudyt(db, {
          broadcasterId: kanal, actorType: actor ? 'admin' : 'system',
          actorId: actor, action: 'guild.role_configured',
          targetType: 'guild', targetId: guild,
          metadata: { subscriber_role_id: role },
        }),
      ]);
      wynik.forEach((element, i) => sprawdzWynik(element, `Zapis konfiguracji roli (operacja ${i + 1})`));
    },

    async pobierzRole({ broadcasterId, guildId }) {
      const wynik = await db.prepare(`
        SELECT subscriber_role_id FROM guild_configs
        WHERE broadcaster_id = ? AND guild_id = ?
      `).bind(wymagajId(broadcasterId, 'ID kanału Kick'), wymagajId(guildId, 'ID serwera Discord')).first();
      return wynik?.subscriber_role_id || null;
    },

    async polaczKonto({ broadcasterId, discordUserId, kickUserId, kickUsername, actorId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const discord = wymagajId(discordUserId, 'ID użytkownika Discord');
      const kick = wymagajId(kickUserId, 'ID użytkownika Kick');
      const nick = normalizujNick(kickUsername);
      const teraz = Date.now();
      const polecenia = [
        // Zachowaj stare Kick ID i wygeneruj trwały revoke dla każdej skonfigurowanej gildii.
        db.prepare(`
          INSERT INTO role_grants
            (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
             status, desired_state, operation_generation, attempt_count, next_retry_at_ms,
             created_at_ms, updated_at_ms)
          SELECT al.broadcaster_id, gc.guild_id, al.discord_user_id, al.kick_user_id,
                 gc.subscriber_role_id, 'pending_revoke', 'revoke', 1, 0, 0, ?, ?
          FROM account_links al
          JOIN guild_configs gc ON gc.broadcaster_id = al.broadcaster_id
          WHERE al.broadcaster_id = ? AND al.discord_user_id = ?
          ON CONFLICT(broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id)
          DO UPDATE SET status = 'pending_revoke', desired_state = 'revoke',
            operation_generation = role_grants.operation_generation + 1,
            attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
            lease_token = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_token ELSE NULL END,
            lease_expires_at_ms = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_expires_at_ms ELSE NULL END,
            updated_at_ms = excluded.updated_at_ms
        `).bind(teraz, teraz, kanal, discord, teraz, teraz),
        db.prepare('DELETE FROM account_links WHERE broadcaster_id = ? AND discord_user_id = ?').bind(kanal, discord),
        db.prepare(`
          INSERT INTO account_links
            (broadcaster_id, discord_user_id, kick_user_id, kick_username, linked_at_ms, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, ?)
        `).bind(kanal, discord, kick, nick, teraz, teraz),
        db.prepare(`
          UPDATE subscriptions
          SET kick_user_id = ?
          WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
            AND kick_user_id IS NULL
            AND EXISTS (
              SELECT 1 FROM account_links
              WHERE broadcaster_id = ? AND discord_user_id = ?
                AND kick_user_id = ? AND kick_username = ? COLLATE NOCASE
            )
            AND (
              SELECT COUNT(DISTINCT kick_user_id) FROM account_links
              WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
            ) = 1
        `).bind(kick, kanal, nick, kanal, discord, kick, nick, kanal, nick),
        db.prepare(`
          UPDATE subscriptions
          SET kick_username = ?, updated_at_ms = ?
          WHERE broadcaster_id = ? AND kick_user_id = ?
            AND kick_username IS NOT ?
        `).bind(nick, teraz, kanal, kick, nick),
        // Grant jest tworzony wyłącznie dla wiarygodnej, aktualnie aktywnej subskrypcji.
        db.prepare(`
          INSERT INTO role_grants
            (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
             status, desired_state, operation_generation, attempt_count, next_retry_at_ms,
             created_at_ms, updated_at_ms)
          SELECT al.broadcaster_id, gc.guild_id, al.discord_user_id, al.kick_user_id,
                 gc.subscriber_role_id, 'pending_grant', 'grant', 1, 0, 0, ?, ?
          FROM account_links al
          JOIN guild_configs gc ON gc.broadcaster_id = al.broadcaster_id
          WHERE al.broadcaster_id = ? AND al.discord_user_id = ? AND al.kick_user_id = ?
            AND EXISTS (
              SELECT 1 FROM subscriptions sub
              WHERE sub.broadcaster_id = al.broadcaster_id
                AND sub.kick_user_id = al.kick_user_id
                AND sub.expires_at_ms > ?
                AND sub.source IN (
                  'channel.subscription.new', 'channel.subscription.renewal',
                  'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
                )
            )
          ON CONFLICT(broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id)
          DO UPDATE SET status = 'pending_grant', desired_state = 'grant',
            operation_generation = role_grants.operation_generation + 1,
            attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
            lease_token = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_token ELSE NULL END,
            lease_expires_at_ms = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_expires_at_ms ELSE NULL END,
            updated_at_ms = excluded.updated_at_ms
        `).bind(teraz, teraz, kanal, discord, kick, teraz, teraz, teraz),
        przygotujAudyt(db, {
          broadcasterId: kanal, actorType: actorId ? 'admin' : 'discord_user',
          actorId: actorId || discord, action: 'account.linked',
          targetType: 'discord_user', targetId: discord,
          metadata: { kick_user_id: kick, kick_username: nick },
        }),
      ];
      // Link, stary revoke, warunkowy nowy grant i audit są jedną transakcją D1.
      const wyniki = await db.batch(polecenia);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Łączenie kont (operacja ${i + 1})`));
    },

    async uzupelnijIdSubskrypcjiPoNicku({ broadcasterId, kickUserId, kickUsername }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const kick = wymagajId(kickUserId, 'ID użytkownika Kick');
      const nick = normalizujNick(kickUsername);
      const wynik = await db.prepare(`
        UPDATE subscriptions
        SET kick_user_id = ?
        WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
          AND kick_user_id IS NULL
          AND EXISTS (
            SELECT 1 FROM account_links
            WHERE broadcaster_id = ? AND kick_user_id = ?
              AND kick_username = ? COLLATE NOCASE
          )
          AND (
            SELECT COUNT(DISTINCT kick_user_id) FROM account_links
            WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
          ) = 1
      `).bind(kick, kanal, nick, kanal, kick, nick, kanal, nick).run();
      sprawdzWynik(wynik, 'Uzupełnienie ID historycznych subskrypcji');
      return Number(wynik.meta?.changes || 0);
    },

    async odlaczKonto({ broadcasterId, discordUserId, expectedKickUserId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const discord = wymagajId(discordUserId, 'ID użytkownika Discord');
      const kick = wymagajId(expectedKickUserId, 'Oczekiwany Kick User ID');
      const teraz = Date.now();
      const metadata = JSON.stringify({ kick_user_id: kick });
      const wynik = await db.batch([
        db.prepare(`
          INSERT INTO role_grants
            (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
             status, desired_state, operation_generation, attempt_count, next_retry_at_ms,
             created_at_ms, updated_at_ms)
          SELECT al.broadcaster_id, gc.guild_id, al.discord_user_id, al.kick_user_id,
                 gc.subscriber_role_id, 'pending_revoke', 'revoke', 1, 0, 0, ?, ?
          FROM account_links al
          JOIN guild_configs gc ON gc.broadcaster_id = al.broadcaster_id
          WHERE al.broadcaster_id = ? AND al.discord_user_id = ? AND al.kick_user_id = ?
          ON CONFLICT(broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id)
          DO UPDATE SET status = 'pending_revoke', desired_state = 'revoke',
            operation_generation = role_grants.operation_generation + 1,
            attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
            lease_token = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_token ELSE NULL END,
            lease_expires_at_ms = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_expires_at_ms ELSE NULL END,
            updated_at_ms = excluded.updated_at_ms
        `).bind(teraz, teraz, kanal, discord, kick, teraz, teraz),
        db.prepare(`
          INSERT INTO audit_log
            (broadcaster_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at_ms)
          SELECT broadcaster_id, 'discord_user', discord_user_id, 'account.unlinked',
                 'discord_user', discord_user_id, ?, ?
          FROM account_links
          WHERE broadcaster_id = ? AND discord_user_id = ? AND kick_user_id = ?
        `).bind(metadata, teraz, kanal, discord, kick),
        db.prepare(`
          DELETE FROM account_links
          WHERE broadcaster_id = ? AND discord_user_id = ? AND kick_user_id = ?
        `).bind(kanal, discord, kick),
      ]);
      wynik.forEach((element, i) => sprawdzWynik(element, `Odłączanie kont (operacja ${i + 1})`));
      return Number(wynik[2]?.meta?.changes || 0) === 1;
    },

    async uzgodnijRoleSubskrybentow({ broadcasterId, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const now = Number(teraz);
      if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('Nieprawidłowy czas uzgadniania ról.');
      const wynik = await db.prepare(`
        INSERT INTO role_grants
          (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
           status, desired_state, operation_generation, attempt_count, next_retry_at_ms,
           created_at_ms, updated_at_ms)
        SELECT al.broadcaster_id, gc.guild_id, al.discord_user_id, al.kick_user_id,
               gc.subscriber_role_id,
               CASE WHEN EXISTS (
                 SELECT 1 FROM subscriptions sub
                 WHERE sub.broadcaster_id = al.broadcaster_id
                   AND sub.kick_user_id = al.kick_user_id
                   AND sub.expires_at_ms > ?
                   AND sub.source IN (
                     'channel.subscription.new', 'channel.subscription.renewal',
                     'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
                   )
               ) THEN 'pending_grant' ELSE 'pending_revoke' END,
               CASE WHEN EXISTS (
                 SELECT 1 FROM subscriptions sub
                 WHERE sub.broadcaster_id = al.broadcaster_id
                   AND sub.kick_user_id = al.kick_user_id
                   AND sub.expires_at_ms > ?
                   AND sub.source IN (
                     'channel.subscription.new', 'channel.subscription.renewal',
                     'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
                   )
               ) THEN 'grant' ELSE 'revoke' END,
               1, 0, 0, ?, ?
        FROM account_links al
        JOIN guild_configs gc ON gc.broadcaster_id = al.broadcaster_id
        WHERE al.broadcaster_id = ?
          AND EXISTS (
            SELECT 1 FROM subscriptions sub
            WHERE sub.broadcaster_id = al.broadcaster_id
              AND sub.kick_user_id = al.kick_user_id
              AND sub.source IN (
                'channel.subscription.new', 'channel.subscription.renewal',
                'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
              )
          )
        ON CONFLICT(broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id)
        DO UPDATE SET
          status = CASE WHEN excluded.desired_state = 'grant' THEN 'pending_grant' ELSE 'pending_revoke' END,
          desired_state = excluded.desired_state,
          operation_generation = role_grants.operation_generation + 1,
          attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
          lease_token = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_token ELSE NULL END,
          lease_expires_at_ms = CASE WHEN role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ? THEN role_grants.lease_expires_at_ms ELSE NULL END,
          updated_at_ms = excluded.updated_at_ms
        WHERE role_grants.desired_state IS NOT excluded.desired_state
      `).bind(now, now, now, now, kanal, now, now).run();
      sprawdzWynik(wynik, 'Uzgadnianie trwałego rejestru ról');
      return Number(wynik.meta?.changes || 0);
    },

    async uzgodnijRoleSubskrybenta({ broadcasterId, guildId, discordUserId, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const guild = wymagajId(guildId, 'ID serwera Discord');
      const discord = wymagajId(discordUserId, 'ID użytkownika Discord');
      const now = Number(teraz);
      if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('Nieprawidłowy czas uzgadniania ról członka.');
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET status = CASE WHEN EXISTS (
              SELECT 1 FROM subscriptions sub
              WHERE sub.broadcaster_id = role_grants.broadcaster_id
                AND sub.kick_user_id = role_grants.kick_user_id
                AND sub.expires_at_ms > ?
                AND sub.source IN (
                  'channel.subscription.new', 'channel.subscription.renewal',
                  'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
                )
            ) THEN 'pending_grant' ELSE 'pending_revoke' END,
            desired_state = CASE WHEN EXISTS (
              SELECT 1 FROM subscriptions sub
              WHERE sub.broadcaster_id = role_grants.broadcaster_id
                AND sub.kick_user_id = role_grants.kick_user_id
                AND sub.expires_at_ms > ?
                AND sub.source IN (
                  'channel.subscription.new', 'channel.subscription.renewal',
                  'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
                )
            ) THEN 'grant' ELSE 'revoke' END,
            operation_generation = operation_generation + 1,
            attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
            lease_token = CASE WHEN lease_token IS NOT NULL AND lease_expires_at_ms > ? THEN lease_token ELSE NULL END,
            lease_expires_at_ms = CASE WHEN lease_token IS NOT NULL AND lease_expires_at_ms > ? THEN lease_expires_at_ms ELSE NULL END,
            updated_at_ms = ?
        WHERE broadcaster_id = ? AND guild_id = ? AND discord_user_id = ?
          AND role_id = (
            SELECT gc.subscriber_role_id FROM guild_configs gc
            WHERE gc.broadcaster_id = role_grants.broadcaster_id
              AND gc.guild_id = role_grants.guild_id
          )
          AND EXISTS (
            SELECT 1 FROM account_links al
            WHERE al.broadcaster_id = role_grants.broadcaster_id
              AND al.discord_user_id = role_grants.discord_user_id
              AND al.kick_user_id = role_grants.kick_user_id
          )
          AND EXISTS (
            SELECT 1 FROM subscriptions sub
            WHERE sub.broadcaster_id = role_grants.broadcaster_id
              AND sub.kick_user_id = role_grants.kick_user_id
              AND sub.source IN (
                'channel.subscription.new', 'channel.subscription.renewal',
                'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
              )
          )
          AND desired_state <> CASE WHEN EXISTS (
            SELECT 1 FROM subscriptions sub
            WHERE sub.broadcaster_id = role_grants.broadcaster_id
              AND sub.kick_user_id = role_grants.kick_user_id
              AND sub.expires_at_ms > ?
              AND sub.source IN (
                'channel.subscription.new', 'channel.subscription.renewal',
                'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin'
              )
          ) THEN 'grant' ELSE 'revoke' END
      `).bind(now, now, now, now, now, kanal, guild, discord, now).run();
      sprawdzWynik(wynik, 'Uzgadnianie roli pojedynczego członka');
      return Number(wynik.meta?.changes || 0);
    },

    async obudzZadaniaRoli({ broadcasterId, guildId, discordUserId, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const guild = wymagajId(guildId, 'ID serwera Discord');
      const discord = wymagajId(discordUserId, 'ID użytkownika Discord');
      const now = Number(teraz);
      if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('Nieprawidłowy czas wznowienia zadania roli.');
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET status = 'pending_grant', operation_generation = operation_generation + 1,
            attempt_count = 0, next_retry_at_ms = 0, last_error = NULL,
            updated_at_ms = ?
        WHERE broadcaster_id = ? AND guild_id = ? AND discord_user_id = ?
          AND desired_state = 'grant' AND status IN ('granted', 'retry')
      `).bind(now, kanal, guild, discord).run();
      sprawdzWynik(wynik, 'Wznowienie grantów po ponownym dołączeniu użytkownika');
      return Number(wynik.meta?.changes || 0);
    },

    async pobierzOczekujaceRole({ broadcasterId, limit = 50, afterId = 0, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const bezpiecznyLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 50));
      const cursor = Number(afterId);
      const now = Number(teraz);
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(now) || now < 0) {
        throw new TypeError('Nieprawidłowy kursor lub czas kolejki ról.');
      }
      const wynik = await db.prepare(`
        SELECT id, broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
               status, desired_state, operation_generation, attempt_count, next_retry_at_ms
        FROM role_grants
        WHERE broadcaster_id = ?
          AND status IN ('pending_grant', 'pending_revoke', 'retry')
          AND next_retry_at_ms <= ?
          AND (lease_token IS NULL OR lease_expires_at_ms <= ?)
          AND id > ?
        ORDER BY id LIMIT ?
      `).bind(kanal, now, now, cursor, bezpiecznyLimit).all();
      return wynik?.results || [];
    },

    async przejmijZadanieRoli({ broadcasterId, id, generation, leaseToken, leaseMs = 60_000, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const rowId = Number(id);
      const gen = Number(generation);
      const lease = String(leaseToken || '');
      const duration = Number(leaseMs);
      const now = Number(teraz);
      if (!Number.isSafeInteger(rowId) || rowId <= 0 || !Number.isSafeInteger(gen) || gen <= 0
        || !/^[A-Za-z0-9_-]{20,200}$/.test(lease)
        || !Number.isSafeInteger(duration) || duration < 5_000 || duration > 120_000
        || !Number.isSafeInteger(now) || now < 0) {
        throw new TypeError('Nieprawidłowe dane przejęcia zadania roli.');
      }
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET lease_token = ?, lease_expires_at_ms = ?, updated_at_ms = ?
        WHERE broadcaster_id = ? AND id = ? AND operation_generation = ?
          AND status IN ('pending_grant', 'pending_revoke', 'retry')
          AND next_retry_at_ms <= ?
          AND (lease_token IS NULL OR lease_expires_at_ms <= ?)
          -- One active mutation per Discord member and guild, across all Kick identities/roles.
          AND NOT EXISTS (
            SELECT 1 FROM role_grants active
            WHERE active.guild_id = role_grants.guild_id
              AND active.discord_user_id = role_grants.discord_user_id
              AND active.id <> role_grants.id
              AND active.lease_token IS NOT NULL
              AND active.lease_expires_at_ms > ?
          )
          -- Never let a grant overtake a pending revoke for the same member.
          AND (
            role_grants.desired_state = 'revoke'
            OR NOT EXISTS (
              SELECT 1 FROM role_grants revoke_task
              WHERE revoke_task.guild_id = role_grants.guild_id
                AND revoke_task.discord_user_id = role_grants.discord_user_id
                AND revoke_task.desired_state = 'revoke'
                AND revoke_task.status IN ('pending_revoke', 'retry')
            )
          )
      `).bind(lease, now + duration, now, kanal, rowId, gen, now, now, now).run();
      sprawdzWynik(wynik, 'Przejęcie zadania roli');
      return Number(wynik.meta?.changes || 0) === 1;
    },

    async odnowLeaseZadaniaRoli({ broadcasterId, id, generation, leaseToken, leaseMs = 60_000, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const rowId = Number(id);
      const gen = Number(generation);
      const lease = String(leaseToken || '');
      const duration = Number(leaseMs);
      const now = Number(teraz);
      if (!Number.isSafeInteger(rowId) || rowId <= 0 || !Number.isSafeInteger(gen) || gen <= 0
        || !/^[A-Za-z0-9_-]{20,200}$/.test(lease)
        || !Number.isSafeInteger(duration) || duration < 5_000 || duration > 120_000
        || !Number.isSafeInteger(now) || now < 0) {
        throw new TypeError('Nieprawidłowe dane odnowienia lease zadania roli.');
      }
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET lease_expires_at_ms = ?, updated_at_ms = ?
        WHERE broadcaster_id = ? AND id = ? AND operation_generation = ? AND lease_token = ?
          AND lease_expires_at_ms > ?
          AND status IN ('pending_grant', 'pending_revoke', 'retry')
      `).bind(now + duration, now, kanal, rowId, gen, lease, now).run();
      sprawdzWynik(wynik, 'Odnowienie lease zadania roli');
      return Number(wynik.meta?.changes || 0) === 1;
    },

    async zwolnijStaleLeaseRoli({ broadcasterId, id, generation, leaseToken, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const rowId = Number(id);
      const gen = Number(generation);
      const lease = String(leaseToken || '');
      const now = Number(teraz);
      if (!Number.isSafeInteger(rowId) || rowId <= 0 || !Number.isSafeInteger(gen) || gen <= 0
        || !/^[A-Za-z0-9_-]{20,200}$/.test(lease)
        || !Number.isSafeInteger(now) || now < 0) {
        throw new TypeError('Nieprawidłowe dane zwolnienia przestarzałego lease.');
      }
      const warunek = 'broadcaster_id = ? AND id = ? AND operation_generation <> ? AND lease_token = ? AND lease_expires_at_ms > ?';
      const audyt = db.prepare(`
        INSERT INTO audit_log
          (broadcaster_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at_ms)
        SELECT broadcaster_id, 'system', NULL, 'role_grant.stale_lease_released',
               'role_grant', CAST(id AS TEXT),
               json_object('stale_generation', ?, 'current_generation', operation_generation), ?
        FROM role_grants WHERE ${warunek}
      `).bind(gen, now, kanal, rowId, gen, lease, now);
      const aktualizacja = db.prepare(`
        UPDATE role_grants
        SET lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
        WHERE ${warunek}
      `).bind(now, kanal, rowId, gen, lease, now);
      const wyniki = await db.batch([audyt, aktualizacja]);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Zwolnienie przestarzałego lease (operacja ${i + 1})`));
      return Number(wyniki[1]?.meta?.changes || 0) === 1;
    },

    async zakonczZadanieRoli({ broadcasterId, id, generation, leaseToken, status, lastError = null, nextRetryAtMs = 0, leaseHoldMs = 0, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const rowId = Number(id);
      const gen = Number(generation);
      const lease = String(leaseToken || '');
      const dozwolone = new Set(['granted', 'revoked', 'retry', 'failed']);
      const now = Number(teraz);
      const retryAt = Number(nextRetryAtMs);
      const hold = Number(leaseHoldMs);
      const holdUntil = now + hold;
      if (!Number.isSafeInteger(rowId) || rowId <= 0 || !Number.isSafeInteger(gen) || gen <= 0
        || !/^[A-Za-z0-9_-]{20,200}$/.test(lease) || !dozwolone.has(status)
        || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(retryAt) || retryAt < 0
        || !Number.isSafeInteger(hold) || hold < 0 || hold > 300_000) {
        throw new TypeError('Nieprawidłowe dane zakończenia zadania roli.');
      }
      const errorText = lastError == null ? null : String(lastError)
        .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
        .replace(/\b(access_token|refresh_token|client_secret|bot_api_secret|authorization)\b\s*[:=]\s*[^,\s]+/gi, '$1=[redacted]')
        .slice(0, 500);
      const warunekLease = `
        broadcaster_id = ? AND id = ? AND operation_generation = ? AND lease_token = ? AND lease_expires_at_ms > ?
        AND ((desired_state = 'grant' AND ? = 'granted')
          OR (desired_state = 'revoke' AND ? = 'revoked')
          OR ? IN ('retry', 'failed'))
      `;
      const audyt = db.prepare(`
        INSERT INTO audit_log
          (broadcaster_id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at_ms)
        SELECT broadcaster_id, 'system', NULL, ?, 'role_grant', CAST(id AS TEXT), ?, ?
        FROM role_grants
        WHERE ${warunekLease}
      `).bind(
        `role_grant.${status}`,
        JSON.stringify({ status, operation_generation: gen, next_retry_at_ms: status === 'retry' ? retryAt : 0, lease_hold_ms: status === 'retry' ? hold : 0, last_error: errorText }),
        now, kanal, rowId, gen, lease, now, status, status, status,
      );
      const aktualizacja = db.prepare(`
        UPDATE role_grants
        SET status = ?,
            attempt_count = CASE WHEN ? IN ('retry', 'failed') THEN attempt_count + 1 ELSE attempt_count END,
            next_retry_at_ms = CASE WHEN ? = 'retry' THEN ? ELSE 0 END,
            last_error = ?,
            granted_at_ms = CASE WHEN ? = 'granted' THEN ? ELSE granted_at_ms END,
            revoked_at_ms = CASE WHEN ? = 'revoked' THEN ? ELSE revoked_at_ms END,
            lease_token = CASE WHEN ? > 0 AND ? = 'retry' THEN lease_token ELSE NULL END,
            lease_expires_at_ms = CASE WHEN ? > 0 AND ? = 'retry' THEN ? ELSE NULL END,
            updated_at_ms = ?
        WHERE ${warunekLease}
      `).bind(
        status, status, status, retryAt, errorText,
        status, now, status, now, hold, status, hold, status, holdUntil, now,
        kanal, rowId, gen, lease, now, status, status, status,
      );
      const wyniki = await db.batch([audyt, aktualizacja]);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Zapis wyniku zadania roli (operacja ${i + 1})`));
      return Number(wyniki[1]?.meta?.changes || 0) === 1;
    },

    async pobierzPowiazanie({ broadcasterId, discordUserId }) {
      return db.prepare(`
        SELECT discord_user_id, kick_user_id, kick_username, linked_at_ms
        FROM account_links WHERE broadcaster_id = ? AND discord_user_id = ?
      `).bind(wymagajId(broadcasterId, 'ID kanału Kick'), wymagajId(discordUserId, 'ID użytkownika Discord')).first();
    },

    async pobierzPowiazania({ broadcasterId, limit = 1000, afterDiscordUserId = '' }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const bezpiecznyLimit = Math.max(1, Math.min(1000, Number.parseInt(limit, 10) || 1000));
      const cursor = afterDiscordUserId == null || afterDiscordUserId === ''
        ? '' : wymagajId(afterDiscordUserId, 'kursora Discord');
      const wynik = await db.prepare(`
        SELECT discord_user_id, kick_user_id, kick_username
        FROM account_links
        WHERE broadcaster_id = ? AND discord_user_id > ?
        ORDER BY discord_user_id LIMIT ?
      `).bind(kanal, cursor, bezpiecznyLimit).all();
      return wynik?.results || [];
    },

    async zapiszSubskrypcje({ broadcasterId, kickUserId, kickUsername, expiresAtMs, source }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const nick = normalizujNick(kickUsername);
      const kickId = kickUserId == null ? null : wymagajId(kickUserId, 'ID użytkownika Kick');
      const expiry = Number(expiresAtMs);
      if (!Number.isSafeInteger(expiry) || expiry <= 0) throw new TypeError('Nieprawidłowa data wygaśnięcia subskrypcji.');
      if (!SOURCE_TYPES.has(source)) throw new TypeError('Nieobsługiwane źródło subskrypcji.');
      const klucz = kickId
        ? `id:${kickId}`
        : `name:${nick.toLowerCase()}:unverified:${expiry}:${source}`;
      const polecenia = [];
      if (kickId) {
        polecenia.push(db.prepare(`
          UPDATE subscriptions SET kick_user_id = ?
          WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
            AND kick_user_id IS NULL
            AND EXISTS (
              SELECT 1 FROM account_links
              WHERE broadcaster_id = ? AND kick_user_id = ?
                AND kick_username = ? COLLATE NOCASE
            )
            AND (
              SELECT COUNT(DISTINCT kick_user_id) FROM account_links
              WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
            ) = 1
        `).bind(kickId, kanal, nick, kanal, kickId, nick, kanal, nick));
      }
      polecenia.push(db.prepare(`
        INSERT INTO subscriptions
          (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(broadcaster_id, subscriber_key) DO UPDATE SET
          kick_user_id = CASE
            WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
            THEN COALESCE(excluded.kick_user_id, subscriptions.kick_user_id)
            ELSE subscriptions.kick_user_id
          END,
          kick_username = CASE
            WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
            THEN excluded.kick_username ELSE subscriptions.kick_username
          END,
          expires_at_ms = MAX(subscriptions.expires_at_ms, excluded.expires_at_ms),
          source = CASE
            WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
            THEN excluded.source ELSE subscriptions.source
          END,
          updated_at_ms = CASE
            WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
            THEN excluded.updated_at_ms ELSE subscriptions.updated_at_ms
          END
      `).bind(kanal, klucz, kickId, nick, expiry, source, Date.now()));
      const wyniki = await db.batch(polecenia);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Zapis subskrypcji (operacja ${i + 1})`));
    },

    async sprawdzSubskrypcje({ broadcasterId, kickUserId, kickUsername }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const kickId = kickUserId == null || kickUserId === '' ? null : wymagajId(kickUserId, 'ID użytkownika Kick');
      const nick = kickUsername == null || kickUsername === '' ? null : normalizujNick(kickUsername);
      if (!kickId && !nick) throw new TypeError('Podaj ID lub nick użytkownika Kick.');
      // Sam nick nie jest dowodem tożsamości: może zostać zmieniony lub
      // przejęty przez inną osobę. Bez stabilnego Kick User ID status musi
      // pozostać unknown, bez odpytywania historycznych rekordów po nicku.
      if (!kickId) {
        return { status: 'unknown', subscribed: null, expires_at_ms: null };
      }
      const rekord = await db.prepare(`
        SELECT kick_username, expires_at_ms, source
        FROM subscriptions
        WHERE broadcaster_id = ? AND kick_user_id = ?
        ORDER BY expires_at_ms DESC
        LIMIT 1
      `).bind(kanal, kickId).first();
      // Rekord legacy_unknown nie ma wiarygodnego pochodzenia. Sama data
      // wygaśnięcia nie może być podstawą do nadania ani odebrania roli.
      // Nieznane/null źródło również traktujemy zachowawczo (fail-closed).
      if (!rekord || !Number.isSafeInteger(Number(rekord.expires_at_ms))
        || !SOURCE_TYPES.has(rekord.source)) {
        return { status: 'unknown', subscribed: null, expires_at_ms: null };
      }
      const active = Number(rekord.expires_at_ms) > Date.now();
      return { status: active ? 'active' : 'inactive', subscribed: active, expires_at_ms: Number(rekord.expires_at_ms), username: rekord.kick_username };
    },

    async przejmijWebhook({ broadcasterId, eventId, eventType }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      if (typeof eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(eventId)) throw new TypeError('Nieprawidłowe ID webhooka.');
      if (typeof eventType !== 'string' || eventType.length > 100) throw new TypeError('Nieprawidłowy typ webhooka.');
      const leaseToken = crypto.randomUUID();
      const teraz = Date.now();
      const wynik = await db.prepare(`
        INSERT OR IGNORE INTO webhook_events
          (broadcaster_id, event_id, event_type, status, received_at_ms, lease_token, lease_expires_at_ms)
        VALUES (?, ?, ?, 'processing', ?, ?, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) + 300000)
      `).bind(kanal, eventId, eventType, teraz, leaseToken).run();
      sprawdzWynik(wynik, 'Rejestracja webhooka');
      if (Number(wynik.meta?.changes || 0) === 1) {
        return { status: 'acquired', leaseToken };
      }

      // Rozróżniamy zakończony event, aktywną pracę i ponowne użycie ID.
      // Nie wolno potwierdzić aktywnego duplikatu kodem 200: Kick przestałby
      // ponawiać dostawę, nawet gdy pierwsza instancja później zakończy się błędem.
      const obecny = await db.prepare(`
        SELECT event_type, status
        FROM webhook_events
        WHERE broadcaster_id = ? AND event_id = ?
      `).bind(kanal, eventId).first();

      if (!obecny) return { status: 'processing' };
      if (obecny.event_type !== eventType) return { status: 'conflict' };
      if (obecny.status === 'processed') return { status: 'processed' };

      // Przejęcie wymaga failed albo wygasłego lease; token odgradza poprzednią instancję.
      const ponowienie = await db.prepare(`
        UPDATE webhook_events
        SET status = 'processing', received_at_ms = ?, processed_at_ms = NULL,
          lease_token = ?,
          lease_expires_at_ms = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) + 300000
        WHERE broadcaster_id = ? AND event_id = ? AND event_type = ?
          AND (
            status = 'failed'
            OR (status = 'processing' AND (
              lease_expires_at_ms <= CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
              OR (lease_expires_at_ms IS NULL AND received_at_ms <
                CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - 300000)
            ))
          )
      `).bind(teraz, leaseToken, kanal, eventId, eventType).run();
      sprawdzWynik(ponowienie, 'Ponowne przejęcie webhooka');
      return Number(ponowienie.meta?.changes || 0) === 1
        ? { status: 'acquired', leaseToken }
        : { status: 'processing' };
    },

    async zakonczWebhook({ broadcasterId, eventId, leaseToken, subscriptions }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      if (typeof leaseToken !== 'string' || !/^[0-9a-f-]{36}$/i.test(leaseToken)) {
        throw new TypeError('Nieprawidłowy token lease webhooka.');
      }
      if (!Array.isArray(subscriptions) || subscriptions.length > 500) {
        throw new TypeError('Nieprawidłowa lista subskrypcji z webhooka.');
      }

      // Porcje 44 odbiorców mieszczą heartbeat i maksymalnie 88 zapisów w jednym batchu.
      for (let offset = 0; offset < subscriptions.length; offset += 44) {
        const teraz = Date.now();
        const polecenia = [db.prepare(`
          UPDATE webhook_events
          SET lease_expires_at_ms = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) + 300000
          WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
            AND lease_token = ?
            AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
        `).bind(kanal, eventId, leaseToken)];

        for (const sub of subscriptions.slice(offset, offset + 44)) {
          const nick = normalizujNick(sub.kickUsername);
          const kickId = sub.kickUserId == null ? null : wymagajId(sub.kickUserId, 'ID użytkownika Kick');
          const expiry = Number(sub.expiresAtMs);
          if (!Number.isSafeInteger(expiry) || expiry <= 0 || !SOURCE_TYPES.has(sub.source)) throw new TypeError('Nieprawidłowe dane subskrypcji.');
          const klucz = kickId
            ? `id:${kickId}`
            : `name:${nick.toLowerCase()}:unverified:${eventId}`;

          if (kickId) {
            polecenia.push(db.prepare(`
              UPDATE subscriptions SET kick_user_id = ?
              WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
                AND kick_user_id IS NULL
                AND EXISTS (
                  SELECT 1 FROM account_links
                  WHERE broadcaster_id = ? AND kick_user_id = ?
                    AND kick_username = ? COLLATE NOCASE
                )
                AND (
                  SELECT COUNT(DISTINCT kick_user_id) FROM account_links
                  WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
                ) = 1
                AND EXISTS (
                  SELECT 1 FROM webhook_events
                  WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
                    AND lease_token = ?
                    AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
                )
            `).bind(kickId, kanal, nick, kanal, kickId, nick, kanal, nick, kanal, eventId, leaseToken));
          }

          polecenia.push(db.prepare(`
            INSERT INTO subscriptions
              (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms)
            SELECT ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM webhook_events
              WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
                AND lease_token = ?
                AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
            )
            ON CONFLICT(broadcaster_id, subscriber_key) DO UPDATE SET
              kick_user_id = CASE
                WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
                THEN COALESCE(excluded.kick_user_id, subscriptions.kick_user_id)
                ELSE subscriptions.kick_user_id
              END,
              kick_username = CASE
                WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
                THEN excluded.kick_username ELSE subscriptions.kick_username
              END,
              expires_at_ms = MAX(subscriptions.expires_at_ms, excluded.expires_at_ms),
              source = CASE
                WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
                THEN excluded.source ELSE subscriptions.source
              END,
              updated_at_ms = CASE
                WHEN excluded.expires_at_ms > subscriptions.expires_at_ms
                THEN excluded.updated_at_ms ELSE subscriptions.updated_at_ms
              END
          `).bind(kanal, klucz, kickId, nick, expiry, sub.source, teraz, kanal, eventId, leaseToken));
        }

        const wyniki = await db.batch(polecenia);
        wyniki.forEach((wynik, idx) => sprawdzWynik(wynik, `Zapis webhooka (operacja ${offset + idx})`));
        if (Number(wyniki[0]?.meta?.changes || 0) !== 1) {
          throw new Error('Utracono lease webhooka podczas zapisu.');
        }
      }

      const teraz = Date.now();
      const finalizacja = await db.prepare(`
        UPDATE webhook_events SET status = 'processed', processed_at_ms = ?,
          lease_token = NULL, lease_expires_at_ms = NULL
        WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
          AND lease_token = ?
          AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
      `).bind(teraz, kanal, eventId, leaseToken).run();
      sprawdzWynik(finalizacja, 'Finalizacja webhooka');
      if (Number(finalizacja.meta?.changes || 0) !== 1) {
        throw new Error('Utracono lease webhooka przed finalizacją.');
      }
    },

    async oznaczWebhookNieudany({ broadcasterId, eventId, leaseToken }) {
      if (typeof leaseToken !== 'string' || !/^[0-9a-f-]{36}$/i.test(leaseToken)) return false;
      const wynik = await db.prepare(`
        UPDATE webhook_events SET status = 'failed',
          lease_token = NULL, lease_expires_at_ms = NULL
        WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
          AND lease_token = ?
          AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
      `).bind(wymagajId(broadcasterId, 'ID kanału Kick'), eventId, leaseToken).run();
      sprawdzWynik(wynik, 'Oznaczenie błędnego webhooka');
      return Number(wynik.meta?.changes || 0) === 1;
    },


    async importujPowiazanieMigracja({ broadcasterId, sourceKey, discordUserId, kickUserId, kickUsername, linkedAtMs, leaseToken }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const discord = wymagajId(discordUserId, 'ID użytkownika Discord');
      const kick = wymagajId(kickUserId, 'ID użytkownika Kick');
      const nick = normalizujNick(kickUsername);
      if (typeof sourceKey !== 'string' || !sourceKey.startsWith('link:discord:') || sourceKey.length > 256) throw new TypeError('Nieprawidłowy klucz źródłowy powiązania.');
      if (typeof leaseToken !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(leaseToken)) throw new TypeError('Nieprawidłowy token blokady migracji.');
      const teraz = Date.now();
      const linkedAt = Number.isSafeInteger(Number(linkedAtMs)) && Number(linkedAtMs) > 0 ? Number(linkedAtMs) : teraz;
      const wyniki = await db.batch([
        db.prepare(`
          INSERT INTO account_links (broadcaster_id, discord_user_id, kick_user_id, kick_username, linked_at_ms, updated_at_ms)
          SELECT ?, ?, ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
              AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
          )
          ON CONFLICT DO NOTHING
        `).bind(kanal, discord, kick, nick, linkedAt, teraz, kanal, leaseToken),
        // Gdy źródłowy rekord tego samego Discord ID został poprawiony, aktualizujemy
        // jego Kick ID/nick tylko wtedy, gdy nowy Kick ID nie należy do innego konta.
        db.prepare(`
          UPDATE account_links SET kick_user_id = ?, kick_username = ?, updated_at_ms = ?
          WHERE broadcaster_id = ? AND discord_user_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM account_links AS other
              WHERE other.broadcaster_id = ? AND other.kick_user_id = ?
                AND other.discord_user_id != ?
            )
            AND EXISTS (
              SELECT 1 FROM migration_runs
              WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
                AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
            )
        `).bind(kick, nick, teraz, kanal, discord, kanal, kick, discord, kanal, leaseToken),
        db.prepare(`
          INSERT OR IGNORE INTO migration_items (broadcaster_id, phase, source_key, imported_at_ms)
          SELECT ?, 'links', ?, ?
          WHERE EXISTS (
            SELECT 1 FROM account_links
            WHERE broadcaster_id = ? AND discord_user_id = ? AND kick_user_id = ?
          )
          AND EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
              AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
          )
        `).bind(kanal, sourceKey, teraz, kanal, discord, kick, kanal, leaseToken),
        db.prepare(`
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
              AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
          ) THEN COALESCE((
            SELECT 1 FROM migration_items AS item
            JOIN account_links AS link
              ON link.broadcaster_id = item.broadcaster_id
             AND link.discord_user_id = ? AND link.kick_user_id = ?
            WHERE item.broadcaster_id = ? AND item.phase = 'links'
              AND item.source_key = ? LIMIT 1
          ), 0) ELSE -1 END AS imported
        `).bind(kanal, leaseToken, discord, kick, kanal, sourceKey),
      ]);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Idempotentny import powiązania (operacja ${i + 1})`));
      const imported = Number(wyniki[3]?.results?.[0]?.imported ?? -1);
      if (imported < 0) throw new Error('Utracono lease migracji podczas importu powiązania.');
      return imported === 1;
    },

    async importujSubskrypcjeMigracja({ broadcasterId, sourceKey, kickUserId, kickUsername, expiresAtMs, source, leaseToken }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const nick = normalizujNick(kickUsername);
      const kickId = kickUserId == null ? null : wymagajId(kickUserId, 'ID użytkownika Kick');
      const expiry = Number(expiresAtMs);
      if (!Number.isSafeInteger(expiry) || expiry <= 0) throw new TypeError('Nieprawidłowa data wygaśnięcia subskrypcji.');
      const znormalizowaneZrodlo = normalizujSource(source);
      if (typeof sourceKey !== 'string' || !sourceKey.startsWith('sub:') || sourceKey.length > 256) throw new TypeError('Nieprawidłowy klucz źródłowy subskrypcji.');
      if (typeof leaseToken !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(leaseToken)) throw new TypeError('Nieprawidłowy token blokady migracji.');
      const teraz = Date.now();
      // Nick-only observations get their own stable row. They must never extend
      // an entitlement already attributed to a different stable Kick user ID.
      const klucz = kickId
        ? `id:${kickId}`
        : `name:${nick.toLowerCase()}:unverified:${sourceKey}:${expiry}`;
      const terazD1 = `CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;
      const wyniki = await db.batch([
        // Write the entitlement first. If the lease expires before the marker
        // statement, a retry can safely repeat this idempotent upsert.
        db.prepare(`
          INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms)
          SELECT ?, ?, COALESCE(?, (
            SELECT CASE
              WHEN COUNT(DISTINCT kick_user_id) = 1 THEN MIN(kick_user_id)
              ELSE NULL
            END
            FROM account_links
            WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
          )), ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
              AND lease_expires_at_ms > ${terazD1}
          )
          ON CONFLICT(broadcaster_id, subscriber_key) DO UPDATE SET
            kick_user_id = CASE WHEN excluded.expires_at_ms >= subscriptions.expires_at_ms THEN COALESCE(excluded.kick_user_id, subscriptions.kick_user_id) ELSE subscriptions.kick_user_id END,
            kick_username = CASE WHEN excluded.expires_at_ms >= subscriptions.expires_at_ms THEN excluded.kick_username ELSE subscriptions.kick_username END,
            expires_at_ms = MAX(subscriptions.expires_at_ms, excluded.expires_at_ms),
            source = CASE
              WHEN excluded.expires_at_ms > subscriptions.expires_at_ms THEN excluded.source
              WHEN excluded.expires_at_ms = subscriptions.expires_at_ms
                AND subscriptions.source = 'legacy_unknown'
                AND excluded.source <> 'legacy_unknown' THEN excluded.source
              ELSE subscriptions.source
            END,
            updated_at_ms = CASE WHEN excluded.expires_at_ms >= subscriptions.expires_at_ms THEN excluded.updated_at_ms ELSE subscriptions.updated_at_ms END
        `).bind(kanal, klucz, kickId, kanal, nick, nick, expiry, znormalizowaneZrodlo, teraz, kanal, leaseToken),
        db.prepare(`
          INSERT OR IGNORE INTO migration_items (broadcaster_id, phase, source_key, imported_at_ms)
          SELECT ?, 'subscriptions', ?, ?
          WHERE EXISTS (
            SELECT 1 FROM subscriptions
            WHERE broadcaster_id = ? AND subscriber_key = ?
          )
          AND EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
              AND lease_expires_at_ms > ${terazD1}
          )
        `).bind(kanal, sourceKey, teraz, kanal, klucz, kanal, leaseToken),
        // CHECK(phase) wymusza rollback całej paczki, jeśli lease wygasł
        // po zapisie subskrypcji, ale przed zapisaniem markera.
        db.prepare(`
          INSERT INTO migration_items (broadcaster_id, phase, source_key, imported_at_ms)
          SELECT ?, '__lease_lost__', ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
              AND lease_expires_at_ms > ${terazD1}
          )
        `).bind(kanal, sourceKey, teraz, kanal, leaseToken),
        db.prepare(`
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
              AND lease_expires_at_ms > ${terazD1}
          ) THEN CASE WHEN EXISTS (
            SELECT 1 FROM migration_items AS item
            JOIN subscriptions AS sub
              ON sub.broadcaster_id = item.broadcaster_id
             AND sub.subscriber_key = ?
            WHERE item.broadcaster_id = ? AND item.phase = 'subscriptions'
              AND item.source_key = ?
          ) THEN 1 ELSE 0 END ELSE -1 END AS imported
        `).bind(kanal, leaseToken, klucz, kanal, sourceKey),
      ]);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Idempotentny import subskrypcji (operacja ${i + 1})`));
      const imported = Number(wyniki[3]?.results?.[0]?.imported ?? -1);
      if (imported < 0) throw new Error('Utracono lease migracji podczas importu subskrypcji.');
      return imported === 1;
    },

    async policzElementyMigracji({ broadcasterId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const wynik = await db.prepare(`
        SELECT
          SUM(CASE WHEN phase = 'links' THEN 1 ELSE 0 END) AS links,
          SUM(CASE WHEN phase = 'subscriptions' THEN 1 ELSE 0 END) AS subscriptions,
          COUNT(*) AS total
        FROM migration_items WHERE broadcaster_id = ?
      `).bind(kanal).first();
      return {
        links: Number(wynik?.links || 0),
        subscriptions: Number(wynik?.subscriptions || 0),
        total: Number(wynik?.total || 0),
      };
    },

    async zapewnijKanalIPrzejmijMigracje({ broadcasterId, username, leaseToken, teraz = Date.now(), leaseMs = 60_000 }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const nick = normalizujNick(username);
      if (typeof leaseToken !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(leaseToken)) {
        throw new TypeError('Nieprawidłowy token blokady migracji.');
      }
      if (!Number.isSafeInteger(teraz) || teraz <= 0 || !Number.isSafeInteger(leaseMs) || leaseMs < 10_000 || leaseMs > 300_000) {
        throw new TypeError('Nieprawidłowy czas blokady migracji.');
      }
      const terazD1 = `CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;
      // Utworzenie kanału i przejęcie lease są jedną transakcją D1;
      // ocena ważności lease korzysta z zegara bazy, nie zegara Workera.
      const wyniki = await db.batch([
        db.prepare(`
          INSERT INTO channels (broadcaster_id, broadcaster_username, created_at_ms, updated_at_ms)
          SELECT ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM migration_runs
            WHERE broadcaster_id = ? AND status = 'running'
              AND lease_expires_at_ms > ${terazD1} AND lease_token != ?
          )
          ON CONFLICT(broadcaster_id) DO UPDATE SET
            broadcaster_username = excluded.broadcaster_username,
            updated_at_ms = excluded.updated_at_ms
        `).bind(kanal, nick, teraz, teraz, kanal, leaseToken),
        db.prepare(`
          INSERT INTO migration_runs
            (broadcaster_id, status, phase, counts_json, lease_token, lease_expires_at_ms, started_at_ms, updated_at_ms)
          VALUES (?, 'running', 'links', '{}', ?, ${terazD1} + ?, ?, ?)
          ON CONFLICT(broadcaster_id) DO UPDATE SET
            status = CASE WHEN migration_runs.status = 'completed' THEN 'completed' ELSE 'running' END,
            lease_token = excluded.lease_token,
            lease_expires_at_ms = excluded.lease_expires_at_ms,
            updated_at_ms = excluded.updated_at_ms
          WHERE migration_runs.status != 'completed'
            AND (migration_runs.lease_expires_at_ms IS NULL
              OR migration_runs.lease_expires_at_ms <= ${terazD1}
              OR migration_runs.lease_token = ?)
        `).bind(kanal, leaseToken, leaseMs, teraz, teraz, leaseToken),
      ]);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Przygotowanie migracji (operacja ${i + 1})`));
      return Number(wyniki[1]?.meta?.changes || 0) === 1;
    },

    async przejmijMigracje({ broadcasterId, leaseToken, teraz = Date.now(), leaseMs = 60_000 }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      if (typeof leaseToken !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(leaseToken)) {
        throw new TypeError('Nieprawidłowy token blokady migracji.');
      }
      if (!Number.isSafeInteger(teraz) || teraz <= 0 || !Number.isSafeInteger(leaseMs) || leaseMs < 10_000 || leaseMs > 300_000) {
        throw new TypeError('Nieprawidłowy czas blokady migracji.');
      }
      const terazD1 = `CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;
      const wynik = await db.prepare(`
        INSERT INTO migration_runs
          (broadcaster_id, status, phase, counts_json, lease_token, lease_expires_at_ms, started_at_ms, updated_at_ms)
        VALUES (?, 'running', 'links', '{}', ?, ${terazD1} + ?, ?, ?)
        ON CONFLICT(broadcaster_id) DO UPDATE SET
          status = CASE WHEN migration_runs.status = 'completed' THEN 'completed' ELSE 'running' END,
          lease_token = excluded.lease_token,
          lease_expires_at_ms = excluded.lease_expires_at_ms,
          updated_at_ms = excluded.updated_at_ms
        WHERE migration_runs.status != 'completed'
          AND (migration_runs.lease_expires_at_ms IS NULL
            OR migration_runs.lease_expires_at_ms <= ${terazD1}
            OR migration_runs.lease_token = ?)
      `).bind(kanal, leaseToken, leaseMs, teraz, teraz, leaseToken).run();
      sprawdzWynik(wynik, 'Przejęcie blokady migracji');
      return Number(wynik.meta?.changes || 0) === 1;
    },

    async pobierzStanMigracji({ broadcasterId }) {
      return db.prepare(`
        SELECT broadcaster_id, status, phase, cursor, counts_json,
          lease_token, lease_expires_at_ms, started_at_ms, updated_at_ms, completed_at_ms
        FROM migration_runs WHERE broadcaster_id = ?
      `).bind(wymagajId(broadcasterId, 'ID kanału Kick')).first();
    },

    async zapiszPostepMigracji({ broadcasterId, leaseToken, phase, cursor = null, counts, teraz = Date.now(), leaseMs = 60_000 }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      if (typeof leaseToken !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(leaseToken)) throw new TypeError('Nieprawidłowy token blokady migracji.');
      if (!['links', 'subscriptions', 'completed'].includes(phase)) throw new TypeError('Nieprawidłowy etap migracji.');
      if (cursor !== null && (typeof cursor !== 'string' || cursor.length > 2048)) throw new TypeError('Nieprawidłowy kursor migracji.');
      if (!counts || typeof counts !== 'object' || Array.isArray(counts)) throw new TypeError('Nieprawidłowe liczniki migracji.');
      if (!Number.isSafeInteger(teraz) || teraz <= 0 || !Number.isSafeInteger(leaseMs) || leaseMs < 10_000 || leaseMs > 300_000) throw new TypeError('Nieprawidłowy czas blokady migracji.');
      const terazD1 = `CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;
      const wynik = await db.prepare(`
        UPDATE migration_runs SET phase = ?, cursor = ?, counts_json = ?,
          lease_expires_at_ms = ${terazD1} + ?, updated_at_ms = ${terazD1}
        WHERE broadcaster_id = ? AND status = 'running'
          AND lease_token = ? AND lease_expires_at_ms > ${terazD1}
      `).bind(phase, cursor, JSON.stringify(counts), leaseMs, kanal, leaseToken).run();
      sprawdzWynik(wynik, 'Zapis checkpointu migracji');
      return Number(wynik.meta?.changes || 0) === 1;
    },

    async zakonczMigracje({ broadcasterId, leaseToken, teraz = Date.now() }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      if (!Number.isSafeInteger(teraz) || teraz <= 0) throw new TypeError('Nieprawidłowy czas zakończenia migracji.');
      const terazD1 = `CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`;
      const wynik = await db.prepare(`
        UPDATE migration_runs SET status = 'completed', phase = 'completed',
          cursor = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
          completed_at_ms = ${terazD1}, updated_at_ms = ${terazD1}
        WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
          AND lease_expires_at_ms > ${terazD1}
      `).bind(kanal, leaseToken).run();
      sprawdzWynik(wynik, 'Zakończenie migracji');
      return Number(wynik.meta?.changes || 0) === 1;
    },

    async zwolnijMigracje({ broadcasterId, leaseToken, teraz = Date.now() }) {
      const wynik = await db.prepare(`
        UPDATE migration_runs SET lease_token = NULL, lease_expires_at_ms = NULL,
          updated_at_ms = ?
        WHERE broadcaster_id = ? AND status = 'running' AND lease_token = ?
      `).bind(teraz, wymagajId(broadcasterId, 'ID kanału Kick'), leaseToken).run();
      sprawdzWynik(wynik, 'Zwolnienie blokady migracji');
      return Number(wynik.meta?.changes || 0) === 1;
    },

    async oczyscWebhooki({ retentionBeforeMs }) {
      const granica = Number(retentionBeforeMs);
      if (!Number.isSafeInteger(granica) || granica <= 0) {
        throw new TypeError('Nieprawidłowa granica retencji webhooków.');
      }
      const wyniki = await db.batch([
        db.prepare(`
          DELETE FROM webhook_events
          WHERE COALESCE(processed_at_ms, received_at_ms) < ?
        `).bind(granica),
      ]);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Czyszczenie webhooków (operacja ${i + 1})`));
      return Number(wyniki[0]?.meta?.changes || 0);
    },
  };
}
