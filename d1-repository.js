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
      const wyniki = await db.batch([
        // Zmiana skonfigurowanej roli odbiera wyłącznie role wcześniej potwierdzone
        // jako nadane przez bota. Niejednoznaczne pending_grant nie daje prawa do remove.
        db.prepare(`
          UPDATE role_grants
          SET status = 'pending_revoke', updated_at_ms = ?, next_attempt_at_ms = 0,
              lease_token = NULL, lease_expires_at_ms = NULL
          WHERE broadcaster_id = ? AND guild_id = ? AND role_id <> ? AND status = 'active'
        `).bind(teraz, kanal, guild, role),
        db.prepare(`
          UPDATE role_grants
          SET status = 'blocked', updated_at_ms = ?, lease_token = NULL,
              lease_expires_at_ms = NULL,
              last_error = 'Role configuration changed before grant ownership was confirmed'
          WHERE broadcaster_id = ? AND guild_id = ? AND role_id <> ? AND status = 'pending_grant'
        `).bind(teraz, kanal, guild, role),
        db.prepare(`
          INSERT INTO guild_configs
            (broadcaster_id, guild_id, subscriber_role_id, configured_by_discord_id, created_at_ms, updated_at_ms)
          SELECT ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM guild_configs
            WHERE broadcaster_id = ? AND guild_id <> ?
          )
          ON CONFLICT(broadcaster_id, guild_id) DO UPDATE SET
            subscriber_role_id = excluded.subscriber_role_id,
            configured_by_discord_id = excluded.configured_by_discord_id,
            updated_at_ms = excluded.updated_at_ms
        `).bind(kanal, guild, role, actor, teraz, teraz, kanal, guild),
      ]);
      wyniki.forEach((wynik, i) => sprawdzWynik(wynik, `Zapis konfiguracji roli (operacja ${i + 1})`));
      if (Number(wyniki[2]?.meta?.changes || 0) !== 1) {
        throw new Error('Kanał ma już konfigurację roli przypisaną do innego serwera Discord.');
      }
    },

    async pobierzKonfiguracjeRoli({ broadcasterId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const wynik = await db.prepare(`
        SELECT guild_id, subscriber_role_id
        FROM guild_configs
        WHERE broadcaster_id = ?
        ORDER BY guild_id
        LIMIT 2
      `).bind(kanal).all();
      const konfiguracje = wynik?.results || [];
      if (konfiguracje.length > 1) return { ambiguous: true };
      return konfiguracje[0] || null;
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
        // Stara tożsamość traci uprawnienie w tej samej transakcji co przepięcie.
        // Tylko potwierdzone granty wolno odebrać; niejednoznaczny pending_grant
        // zostaje zablokowany, bo nie wiemy, czy Discord zdążył nadać rolę.
        db.prepare(`
          UPDATE role_grants
          SET status = 'pending_revoke', updated_at_ms = ?, next_attempt_at_ms = 0,
              lease_token = NULL, lease_expires_at_ms = NULL
          WHERE broadcaster_id = ? AND discord_user_id = ? AND kick_user_id <> ?
            AND status = 'active'
        `).bind(teraz, kanal, discord, kick),
        db.prepare(`
          UPDATE role_grants
          SET status = 'blocked', updated_at_ms = ?, lease_token = NULL,
              lease_expires_at_ms = NULL,
              last_error = 'Grant identity changed before ownership could be confirmed'
          WHERE broadcaster_id = ? AND discord_user_id = ? AND kick_user_id <> ?
            AND status = 'pending_grant'
        `).bind(teraz, kanal, discord, kick),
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
        // Reconnect is authoritative for the current username of this stable Kick ID.
        // Keep expiry/source untouched; only refresh the display/search username.
        db.prepare(`
          UPDATE subscriptions
          SET kick_username = ?, updated_at_ms = ?
          WHERE broadcaster_id = ? AND kick_user_id = ?
            AND kick_username IS NOT ?
        `).bind(nick, teraz, kanal, kick, nick),
        przygotujAudyt(db, {
          broadcasterId: kanal, actorType: actorId ? 'admin' : 'discord_user',
          actorId: actorId || discord, action: 'account.linked',
          targetType: 'discord_user', targetId: discord,
          metadata: { kick_user_id: kick, kick_username: nick },
        }),
      ];
      // D1 batch wykonuje zestaw atomowo. Konflikt unikalnego kick_user_id wycofa także DELETE.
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

    async odlaczKonto({ broadcasterId, discordUserId, actorId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const discord = wymagajId(discordUserId, 'ID użytkownika Discord');
      const teraz = Date.now();
      const wynik = await db.batch([
        // Zachowujemy ledger do czasu potwierdzenia usunięcia roli w Discord.
        db.prepare(`
          UPDATE role_grants
          SET status = 'pending_revoke', updated_at_ms = ?, next_attempt_at_ms = 0,
              lease_token = NULL, lease_expires_at_ms = NULL
          WHERE broadcaster_id = ? AND discord_user_id = ? AND status = 'active'
        `).bind(teraz, kanal, discord),
        // Grant bez potwierdzonego sukcesu nie daje prawa do usunięcia istniejącej roli.
        db.prepare(`
          UPDATE role_grants
          SET status = 'blocked', updated_at_ms = ?, lease_token = NULL,
              lease_expires_at_ms = NULL,
              last_error = 'Account unlinked before grant ownership could be confirmed'
          WHERE broadcaster_id = ? AND discord_user_id = ? AND status = 'pending_grant'
        `).bind(teraz, kanal, discord),
        db.prepare('DELETE FROM account_links WHERE broadcaster_id = ? AND discord_user_id = ?').bind(kanal, discord),
        przygotujAudyt(db, {
          broadcasterId: kanal, actorType: actorId && actorId !== discord ? 'admin' : 'discord_user',
          actorId: actorId || discord, action: 'account.unlinked',
          targetType: 'discord_user', targetId: discord,
        }),
      ]);
      wynik.forEach((element, i) => sprawdzWynik(element, `Odłączanie kont (operacja ${i + 1})`));
      return Number(wynik[2]?.meta?.changes || 0) > 0;
    },

    async utworzGrantRoli({ broadcasterId, guildId, discordUserId, kickUserId, roleId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const guild = wymagajId(guildId, 'ID serwera Discord');
      const discord = wymagajId(discordUserId, 'ID użytkownika Discord');
      const kick = wymagajId(kickUserId, 'ID użytkownika Kick');
      const role = wymagajId(roleId, 'ID roli Discord');
      const teraz = Date.now();
      const grantId = crypto.randomUUID();
      const wynik = await db.prepare(`
        INSERT INTO role_grants (
          grant_id, broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id,
          status, created_at_ms, updated_at_ms, next_attempt_at_ms
        )
        SELECT ?, ?, ?, ?, ?, ?, 'pending_grant', ?, ?, 0
        WHERE EXISTS (
          SELECT 1 FROM account_links
          WHERE broadcaster_id = ? AND discord_user_id = ? AND kick_user_id = ?
        )
        AND EXISTS (
          SELECT 1 FROM subscriptions current_sub
          WHERE current_sub.broadcaster_id = ? AND current_sub.kick_user_id = ?
            AND current_sub.expires_at_ms > ?
            AND current_sub.source IN ('channel.subscription.new', 'channel.subscription.renewal',
                                       'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin')
            AND current_sub.subscriber_key = (
              SELECT latest.subscriber_key FROM subscriptions latest
              WHERE latest.broadcaster_id = current_sub.broadcaster_id
                AND latest.kick_user_id = current_sub.kick_user_id
              ORDER BY latest.expires_at_ms DESC, latest.subscriber_key DESC
              LIMIT 1
            )
        )
        AND EXISTS (
          SELECT 1 FROM guild_configs
          WHERE broadcaster_id = ? AND guild_id = ? AND subscriber_role_id = ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM role_grants blocked
          WHERE blocked.broadcaster_id = ?
            AND blocked.guild_id = ?
            AND blocked.discord_user_id = ?
            AND blocked.kick_user_id = ?
            AND blocked.role_id = ?
            AND blocked.status = 'blocked'
        )
        ON CONFLICT DO NOTHING
        RETURNING grant_id, status
      `).bind(
        grantId, kanal, guild, discord, kick, role, teraz, teraz,
        kanal, discord, kick, kanal, kick, teraz, kanal, guild, role,
        kanal, guild, discord, kick, role,
      ).first();
      return wynik || null;
    },

    async zaplanujOdebraniaWygaslychGrantow({ broadcasterId }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const teraz = Date.now();
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET status = 'pending_revoke', updated_at_ms = ?, next_attempt_at_ms = 0,
            lease_token = NULL, lease_expires_at_ms = NULL,
            last_error = 'Subscription expiry confirmed by authoritative D1 record'
        WHERE broadcaster_id = ? AND status = 'active'
          AND EXISTS (
            SELECT 1 FROM subscriptions current_sub
            WHERE current_sub.broadcaster_id = role_grants.broadcaster_id
              AND current_sub.kick_user_id = role_grants.kick_user_id
              AND current_sub.expires_at_ms <= ?
              AND current_sub.source IN ('channel.subscription.new', 'channel.subscription.renewal',
                                         'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin')
              AND current_sub.subscriber_key = (
                SELECT latest.subscriber_key FROM subscriptions latest
                WHERE latest.broadcaster_id = current_sub.broadcaster_id
                  AND latest.kick_user_id = current_sub.kick_user_id
                ORDER BY latest.expires_at_ms DESC, latest.subscriber_key DESC
                LIMIT 1
              )
          )
      `).bind(teraz, kanal, teraz).run();
      sprawdzWynik(wynik, 'Planowanie odebrania wygasłych grantów');
      return Number(wynik.meta?.changes || 0);
    },

    async przejmijGrantRoli({ broadcasterId, leaseMs = 60_000 }) {
      const kanal = wymagajId(broadcasterId, 'ID kanału Kick');
      const czasLease = Number(leaseMs);
      if (!Number.isSafeInteger(czasLease) || czasLease < 5_000 || czasLease > 300_000) {
        throw new TypeError('Nieprawidłowy czas lease zadania roli.');
      }
      const teraz = Date.now();
      const leaseToken = crypto.randomUUID();
      return db.prepare(`
        UPDATE role_grants
        SET lease_token = ?, lease_expires_at_ms = ?, updated_at_ms = ?,
            attempt_count = attempt_count + 1
        WHERE grant_id = (
          SELECT grant_id FROM role_grants
          WHERE broadcaster_id = ?
            AND status IN ('pending_grant', 'pending_revoke')
            AND next_attempt_at_ms <= ?
            AND (lease_token IS NULL OR lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)
          ORDER BY
            CASE status WHEN 'pending_revoke' THEN 0 ELSE 1 END,
            next_attempt_at_ms ASC, created_at_ms ASC
          LIMIT 1
        )
        AND status IN ('pending_grant', 'pending_revoke')
        AND next_attempt_at_ms <= ?
        AND (lease_token IS NULL OR lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)
        RETURNING grant_id, broadcaster_id, guild_id, discord_user_id, kick_user_id,
                  role_id, status, attempt_count, lease_token, lease_expires_at_ms
      `).bind(
        leaseToken, teraz + czasLease, teraz, kanal, teraz, teraz, teraz, teraz,
      ).first();
    },

    async potwierdzNadanieGrantRoli({ grantId, leaseToken }) {
      const id = typeof grantId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId) ? grantId : '';
      if (!id) throw new TypeError('Nieprawidłowe ID grantu.');
      if (typeof leaseToken !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaseToken)) {
        throw new TypeError('Nieprawidłowy token lease grantu.');
      }
      const teraz = Date.now();
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET status = CASE
              WHEN EXISTS (
                SELECT 1 FROM account_links l
                WHERE l.broadcaster_id = role_grants.broadcaster_id
                  AND l.discord_user_id = role_grants.discord_user_id
                  AND l.kick_user_id = role_grants.kick_user_id
              )
              AND EXISTS (
                SELECT 1 FROM subscriptions current_sub
                WHERE current_sub.broadcaster_id = role_grants.broadcaster_id
                  AND current_sub.kick_user_id = role_grants.kick_user_id
                  AND current_sub.expires_at_ms > ?
                  AND current_sub.source IN ('channel.subscription.new', 'channel.subscription.renewal',
                                             'channel.subscription.gifts', 'gift', 'new', 'renewal', 'admin')
                  AND current_sub.subscriber_key = (
                    SELECT latest.subscriber_key FROM subscriptions latest
                    WHERE latest.broadcaster_id = current_sub.broadcaster_id
                      AND latest.kick_user_id = current_sub.kick_user_id
                    ORDER BY latest.expires_at_ms DESC, latest.subscriber_key DESC
                    LIMIT 1
                  )
              )
              AND EXISTS (
                SELECT 1 FROM guild_configs g
                WHERE g.broadcaster_id = role_grants.broadcaster_id
                  AND g.guild_id = role_grants.guild_id
                  AND g.subscriber_role_id = role_grants.role_id
              )
              THEN 'active' ELSE 'pending_revoke' END,
            granted_at_ms = ?, revoked_at_ms = NULL, updated_at_ms = ?,
            next_attempt_at_ms = 0, last_error = NULL,
            lease_token = NULL, lease_expires_at_ms = NULL
        WHERE grant_id = ? AND status = 'pending_grant'
          AND lease_token = ? AND lease_expires_at_ms > ?
        RETURNING grant_id, status
      `).bind(teraz, teraz, teraz, id, leaseToken, teraz).first();
      return wynik || null;
    },

    async potwierdzOdebranieGrantRoli({ grantId, leaseToken }) {
      const id = typeof grantId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId) ? grantId : '';
      if (!id) throw new TypeError('Nieprawidłowe ID grantu.');
      if (typeof leaseToken !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaseToken)) {
        throw new TypeError('Nieprawidłowy token lease grantu.');
      }
      const teraz = Date.now();
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET status = 'revoked', revoked_at_ms = ?, updated_at_ms = ?,
            next_attempt_at_ms = 0, last_error = NULL,
            lease_token = NULL, lease_expires_at_ms = NULL
        WHERE grant_id = ? AND status = 'pending_revoke'
          AND lease_token = ? AND lease_expires_at_ms > ?
        RETURNING grant_id, status
      `).bind(teraz, teraz, id, leaseToken, teraz).first();
      return wynik || null;
    },

    async zablokujNiejednoznacznyGrantRoli({ grantId, leaseToken, reason }) {
      const id = typeof grantId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId) ? grantId : '';
      if (!id) throw new TypeError('Nieprawidłowe ID grantu.');
      if (typeof leaseToken !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaseToken)) {
        throw new TypeError('Nieprawidłowy token lease grantu.');
      }
      const opis = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
      const teraz = Date.now();
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET status = 'blocked', updated_at_ms = ?, last_error = ?,
            lease_token = NULL, lease_expires_at_ms = NULL
        WHERE grant_id = ? AND status = 'pending_grant'
          AND lease_token = ? AND lease_expires_at_ms > ?
        RETURNING grant_id, status
      `).bind(teraz, opis || 'Ambiguous Discord role ownership', id, leaseToken, teraz).first();
      return wynik || null;
    },

    async ponowGrantRoli({ grantId, leaseToken, error, retryAfterMs = 30_000 }) {
      const id = typeof grantId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId) ? grantId : '';
      if (!id) throw new TypeError('Nieprawidłowe ID grantu.');
      if (typeof leaseToken !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaseToken)) {
        throw new TypeError('Nieprawidłowy token lease grantu.');
      }
      const opoznienie = Number(retryAfterMs);
      if (!Number.isSafeInteger(opoznienie) || opoznienie < 1_000 || opoznienie > 3_600_000) {
        throw new TypeError('Nieprawidłowe opóźnienie ponowienia grantu.');
      }
      const opis = typeof error === 'string' ? error.trim().slice(0, 500) : '';
      const teraz = Date.now();
      const wynik = await db.prepare(`
        UPDATE role_grants
        SET next_attempt_at_ms = ?, updated_at_ms = ?, last_error = ?,
            lease_token = NULL, lease_expires_at_ms = NULL
        WHERE grant_id = ? AND status IN ('pending_grant', 'pending_revoke')
          AND lease_token = ? AND lease_expires_at_ms > ?
        RETURNING grant_id, status, next_attempt_at_ms
      `).bind(teraz + opoznienie, teraz, opis || 'Role mutation was not confirmed', id, leaseToken, teraz).first();
      return wynik || null;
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
        ORDER BY expires_at_ms DESC, subscriber_key DESC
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
      if (typeof leaseToken !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaseToken)) {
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
      if (typeof leaseToken !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leaseToken)) return false;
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
