/**
 * Shardowany magazyn jednorazowych tokenów OAuth.
 * SQLite DO zapewnia atomowy read-modify-write w transactionSync.
 */
import { DurableObject } from 'cloudflare:workers';

export class OAuthTokenStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = this.ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        token TEXT PRIMARY KEY,
        typ TEXT NOT NULL,
        dane TEXT NOT NULL,
        wygasa_at INTEGER NOT NULL,
        rezerwacja_id TEXT,
        rezerwacja_do INTEGER
      )
    `);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expiry ON oauth_tokens(wygasa_at)');
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        access_token TEXT NOT NULL,
        refresh_token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_generation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        generation INTEGER NOT NULL
      )
    `);
    // Licznik przydziela attempt ID na starcie OAuth. Osobny committed fence
    // zmienia się dopiero po zweryfikowanym zapisie tokenów lub refreshu.
    this.sql.exec(
      'INSERT INTO oauth_generation (id, generation) VALUES (1, 0) ON CONFLICT(id) DO NOTHING',
    );
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_committed_generation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        generation INTEGER NOT NULL
      )
    `);
    this.sql.exec(
      `INSERT INTO oauth_committed_generation (id, generation)
       SELECT 1, generation FROM oauth_generation WHERE id = 1
       ON CONFLICT(id) DO UPDATE SET generation = MAX(oauth_committed_generation.generation, excluded.generation)`,
    );
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS cutover_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        broadcaster_id TEXT NOT NULL,
        backend TEXT NOT NULL CHECK (backend = 'd1')
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS cutover_registry (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        broadcaster_id TEXT NOT NULL,
        backend TEXT NOT NULL CHECK (backend = 'd1')
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_locks (
        lock_name TEXT PRIMARY KEY,
        reservation_id TEXT NOT NULL,
        lease_until INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS request_rate_limits (
        rate_key TEXT PRIMARY KEY,
        request_count INTEGER NOT NULL,
        reset_at_ms INTEGER NOT NULL
      )
    `);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_request_rate_limits_reset ON request_rate_limits(reset_at_ms)');
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_webhook_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('processing', 'processed', 'failed')),
        lease_token TEXT,
        lease_expires_at_ms INTEGER,
        expires_at_ms INTEGER NOT NULL
      )
    `);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_kv_webhook_events_expiry ON kv_webhook_events(expires_at_ms)');
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS migration_preflight_sessions (
        session_id TEXT PRIMARY KEY,
        broadcaster_id TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        links_cursor TEXT,
        subscriptions_cursor TEXT,
        links_complete INTEGER NOT NULL DEFAULT 0,
        subscriptions_complete INTEGER NOT NULL DEFAULT 0,
        counts_json TEXT NOT NULL
      )
    `);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_migration_preflight_expiry ON migration_preflight_sessions(expires_at_ms)');
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS migration_preflight_ids (
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('discord', 'kick')),
        value TEXT NOT NULL,
        source_key TEXT NOT NULL,
        PRIMARY KEY (session_id, kind, value)
      )
    `);

  }


  #sprawdzDaneTokenow(dane) {
    if (!dane || typeof dane !== 'object' || Array.isArray(dane)
      || typeof dane.access_token !== 'string' || !dane.access_token
      || typeof dane.refresh_token !== 'string' || !dane.refresh_token
      || !Number.isSafeInteger(dane.expires_at) || dane.expires_at <= 0) {
      throw new TypeError('Nieprawidłowe dane tokenów właściciela.');
    }
  }

  async pobierzTokeny() {
    return this.sql.exec(
      'SELECT access_token, refresh_token, expires_at FROM oauth_credentials WHERE id = 1',
    ).toArray()[0] || null;
  }

  async zainicjujTokeny(dane) {
    this.#sprawdzDaneTokenow(dane);
    return this.ctx.storage.transactionSync(() => {
      const inserted = this.sql.exec(
        `INSERT INTO oauth_credentials (id, access_token, refresh_token, expires_at)
         VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`,
        dane.access_token, dane.refresh_token, dane.expires_at,
      ).toArray();
      if (inserted.length === 1) {
        const generation = this.sql.exec(
          `INSERT INTO oauth_generation (id, generation)
           VALUES (1, 1)
           ON CONFLICT(id) DO UPDATE SET generation = oauth_generation.generation + 1
           RETURNING generation`,
        ).toArray()[0]?.generation;
        if (!Number.isSafeInteger(generation)) throw new Error('Nie udało się ustawić fence importowanych tokenów OAuth.');
        this.sql.exec(
          `INSERT INTO oauth_committed_generation (id, generation) VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET generation = MAX(oauth_committed_generation.generation, excluded.generation)`,
          generation,
        );
      }
      return this.sql.exec(
        'SELECT access_token, refresh_token, expires_at FROM oauth_credentials WHERE id = 1',
      ).toArray()[0] || null;
    });
  }

  async nowaGeneracjaOAuth() {
    return this.ctx.storage.transactionSync(() => {
      const wpis = this.sql.exec(
        `INSERT INTO oauth_generation (id, generation)
         VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET generation = oauth_generation.generation + 1
         RETURNING generation`,
      ).toArray()[0];
      if (!Number.isSafeInteger(wpis?.generation) || wpis.generation < 1) {
        throw new Error('Nie udało się przydzielić generacji OAuth.');
      }
      return wpis.generation;
    });
  }

  async zapiszTokeny(dane, generacja) {
    this.#sprawdzDaneTokenow(dane);
    if (!Number.isSafeInteger(generacja) || generacja < 1) {
      throw new TypeError('Nieprawidłowa generacja autoryzacji OAuth.');
    }
    return this.ctx.storage.transactionSync(() => {
      const aktualna = this.sql.exec(
        'SELECT generation FROM oauth_generation WHERE id = 1',
      ).toArray()[0];
      const zatwierdzona = this.sql.exec(
        'SELECT generation FROM oauth_committed_generation WHERE id = 1',
      ).toArray()[0];
      const latestAttempt = Number(aktualna?.generation ?? 0);
      const committed = Number(zatwierdzona?.generation ?? 0);
      // Nowszy, ale jeszcze niezweryfikowany start nie blokuje starszego callbacka.
      // Blokuje go dopiero nowszy zapis zweryfikowanej tożsamości albo refresh.
      if (generacja > latestAttempt || generacja <= committed) return false;
      this.sql.exec(
        `INSERT INTO oauth_credentials (id, access_token, refresh_token, expires_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = excluded.refresh_token,
           expires_at = excluded.expires_at`,
        dane.access_token, dane.refresh_token, dane.expires_at,
      );
      this.sql.exec(
        `UPDATE oauth_committed_generation SET generation = ?
         WHERE id = 1 AND generation < ?`,
        generacja, generacja,
      );
      return true;
    });
  }

  async zapiszOdswiezoneTokeny(dane, idBlokady, poprzedniRefreshToken) {
    this.#sprawdzDaneTokenow(dane);
    if (typeof idBlokady !== 'string' || idBlokady.length > 64
      || typeof poprzedniRefreshToken !== 'string' || !poprzedniRefreshToken) return false;
    return this.ctx.storage.transactionSync(() => {
      const blokada = this.sql.exec(
        'SELECT reservation_id FROM oauth_locks WHERE lock_name = ? AND reservation_id = ? AND lease_until > ?',
        'broadcaster', idBlokady, Date.now(),
      ).toArray()[0];
      if (!blokada) return false;
      const wynik = this.sql.exec(
        `UPDATE oauth_credentials
         SET access_token = ?, refresh_token = ?, expires_at = ?
         WHERE id = 1 AND refresh_token = ?
         RETURNING id`,
        dane.access_token, dane.refresh_token, dane.expires_at, poprzedniRefreshToken,
      ).toArray();
      if (wynik.length !== 1) return false;
      const generation = this.sql.exec(
        `INSERT INTO oauth_generation (id, generation)
         VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET generation = oauth_generation.generation + 1
         RETURNING generation`,
      ).toArray()[0]?.generation;
      if (!Number.isSafeInteger(generation)) throw new Error('Nie udało się ustawić fence po odświeżeniu tokenów OAuth.');
      this.sql.exec(
        `UPDATE oauth_committed_generation SET generation = ?
         WHERE id = 1 AND generation < ?`,
        generation, generation,
      );
      return true;
    });
  }

  async zapisz(token, typ, dane, wygasaAt) {
    this.#sprawdz(token, typ);
    if (!dane || typeof dane !== 'object' || Array.isArray(dane)) {
      throw new TypeError('Dane tokena muszą być obiektem.');
    }
    if (!Number.isSafeInteger(wygasaAt) || wygasaAt <= Date.now()) {
      throw new TypeError('Nieprawidłowy termin wygaśnięcia tokena.');
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        'INSERT INTO oauth_tokens (token, typ, dane, wygasa_at) VALUES (?, ?, ?, ?)',
        token, typ, JSON.stringify(dane), wygasaAt,
      );
    });
    const proponowanyAlarm = Math.min(wygasaAt, Date.now() + 60_000);
    const obecnyAlarm = await this.ctx.storage.getAlarm();
    if (obecnyAlarm == null || proponowanyAlarm < obecnyAlarm) {
      await this.ctx.storage.setAlarm(proponowanyAlarm);
    }
    return true;
  }

  async alarm() {
    const teraz = Date.now();
    this.ctx.storage.transactionSync(() => {
      // Rezerwacja rozpoczęta przed wygaśnięciem może dokończyć wymianę OAuth.
      this.sql.exec(
        'DELETE FROM oauth_tokens WHERE wygasa_at <= ? AND (rezerwacja_do IS NULL OR rezerwacja_do <= ?)',
        teraz, teraz,
      );
    });
    const wynik = this.sql.exec(
      `SELECT MIN(CASE WHEN rezerwacja_do > ? THEN rezerwacja_do ELSE wygasa_at END) AS najblizsze
       FROM oauth_tokens`,
      teraz,
    ).toArray()[0];
    if (Number.isSafeInteger(wynik?.najblizsze)) {
      await this.ctx.storage.setAlarm(wynik.najblizsze);
    }
  }

  async zuzyj(token, typ) {
    const rezerwacja = await this.zarezerwuj(token, typ, 30_000);
    if (!rezerwacja) return null;
    if (!await this.zakoncz(token, typ, rezerwacja.id)) return null;
    return rezerwacja.dane;
  }

  async zarezerwuj(token, typ, czasRezerwacji = 30_000) {
    const teraz = Date.now();
    this.#sprawdz(token, typ);
    if (!Number.isSafeInteger(teraz) || teraz < 0
      || !Number.isSafeInteger(czasRezerwacji) || czasRezerwacji < 1_000 || czasRezerwacji > 120_000) {
      throw new TypeError('Nieprawidłowe parametry rezerwacji tokena.');
    }

    return this.ctx.storage.transactionSync(() => {
      const wpis = this.sql.exec(
        'SELECT typ, dane, wygasa_at, rezerwacja_do FROM oauth_tokens WHERE token = ?',
        token,
      ).toArray()[0];
      if (!wpis || wpis.typ !== typ) return null;
      if (wpis.wygasa_at <= teraz) {
        // Nie pozwalamy rozpocząć nowej wymiany po TTL, ale aktywna
        // rezerwacja należy do callbacka, który rozpoczął się przed TTL.
        if (wpis.rezerwacja_do == null || wpis.rezerwacja_do <= teraz) {
          this.sql.exec('DELETE FROM oauth_tokens WHERE token = ?', token);
        }
        return null;
      }
      if (wpis.rezerwacja_do != null && wpis.rezerwacja_do > teraz) return null;
      const id = crypto.randomUUID();
      this.sql.exec(
        'UPDATE oauth_tokens SET rezerwacja_id = ?, rezerwacja_do = ? WHERE token = ?',
        id, teraz + czasRezerwacji, token,
      );
      return { id, dane: JSON.parse(wpis.dane) };
    });
  }

  async zakoncz(token, typ, id) {
    this.#sprawdz(token, typ);
    if (typeof id !== 'string' || id.length > 64) return false;
    return this.ctx.storage.transactionSync(() => {
      const usuniete = this.sql.exec(
        'DELETE FROM oauth_tokens WHERE token = ? AND typ = ? AND rezerwacja_id = ? AND rezerwacja_do > ? RETURNING token',
        token, typ, id, Date.now(),
      ).toArray();
      return usuniete.length === 1;
    });
  }

  async zwolnij(token, typ, id) {
    this.#sprawdz(token, typ);
    if (typeof id !== 'string' || id.length > 64) return false;
    return this.ctx.storage.transactionSync(() => {
      const zmienione = this.sql.exec(
        'UPDATE oauth_tokens SET rezerwacja_id = NULL, rezerwacja_do = NULL WHERE token = ? AND typ = ? AND rezerwacja_id = ? RETURNING token',
        token, typ, id,
      ).toArray();
      return zmienione.length === 1;
    });
  }

  async zarezerwujBlokade(nazwa, czasRezerwacji = 30_000) {
    if (typeof nazwa !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(nazwa)) {
      throw new TypeError('Nieprawidłowa nazwa blokady.');
    }
    const teraz = Date.now();
    if (!Number.isSafeInteger(czasRezerwacji) || czasRezerwacji < 1_000 || czasRezerwacji > 120_000) {
      throw new TypeError('Nieprawidłowy czas blokady.');
    }
    const id = crypto.randomUUID();
    const wynik = this.ctx.storage.transactionSync(() => this.sql.exec(
      `INSERT INTO oauth_locks (lock_name, reservation_id, lease_until)
       VALUES (?, ?, ?)
       ON CONFLICT(lock_name) DO UPDATE SET
         reservation_id = excluded.reservation_id,
         lease_until = excluded.lease_until
       WHERE oauth_locks.lease_until <= ?
       RETURNING lock_name`,
      nazwa, id, teraz + czasRezerwacji, teraz,
    ).toArray());
    return wynik.length === 1 ? id : null;
  }

  async odnówBlokade(nazwa, id, czasRezerwacji = 30_000) {
    if (typeof nazwa !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(nazwa)
      || typeof id !== 'string' || id.length > 64
      || !Number.isSafeInteger(czasRezerwacji) || czasRezerwacji < 1_000 || czasRezerwacji > 120_000) return false;
    const teraz = Date.now();
    return this.ctx.storage.transactionSync(() => this.sql.exec(
      `UPDATE oauth_locks SET lease_until = ?
       WHERE lock_name = ? AND reservation_id = ? AND lease_until > ?
       RETURNING lock_name`,
      teraz + czasRezerwacji, nazwa, id, teraz,
    ).toArray().length === 1);
  }

  async zwolnijBlokade(nazwa, id) {
    if (typeof nazwa !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(nazwa)
      || typeof id !== 'string' || id.length > 64) return false;
    return this.ctx.storage.transactionSync(() => this.sql.exec(
      'DELETE FROM oauth_locks WHERE lock_name = ? AND reservation_id = ? RETURNING lock_name',
      nazwa, id,
    ).toArray().length === 1);
  }

  async consumujLimitZadania(rateKey, limit, windowMs) {
    if (typeof rateKey !== 'string' || !/^[A-Za-z0-9_-]{20,64}:[a-z0-9_-]{1,32}$/.test(rateKey)
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > 3_600_000) {
      throw new TypeError('Nieprawidłowe parametry limitu żądań.');
    }
    const teraz = Date.now();
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM request_rate_limits WHERE reset_at_ms <= ?', teraz);
      const wpis = this.sql.exec(
        'SELECT request_count, reset_at_ms FROM request_rate_limits WHERE rate_key = ?',
        rateKey,
      ).toArray()[0];
      if (!wpis || wpis.reset_at_ms <= teraz) {
        this.sql.exec(
          `INSERT INTO request_rate_limits (rate_key, request_count, reset_at_ms)
           VALUES (?, 1, ?)
           ON CONFLICT(rate_key) DO UPDATE SET request_count = 1, reset_at_ms = excluded.reset_at_ms`,
          rateKey, teraz + windowMs,
        );
        return { allowed: true, retryAfterMs: 0 };
      }
      if (wpis.request_count >= limit) {
        return { allowed: false, retryAfterMs: Math.max(1, wpis.reset_at_ms - teraz) };
      }
      this.sql.exec(
        'UPDATE request_rate_limits SET request_count = request_count + 1 WHERE rate_key = ?',
        rateKey,
      );
      return { allowed: true, retryAfterMs: 0 };
    });
  }

  async przejmijWebhookKV({ eventId, eventType }) {
    if (typeof eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(eventId)) {
      throw new TypeError('Nieprawidłowe ID webhooka.');
    }
    if (!['channel.subscription.new', 'channel.subscription.renewal', 'channel.subscription.gifts'].includes(eventType)) {
      throw new TypeError('Nieobsługiwany typ webhooka.');
    }
    const teraz = Date.now();
    const leaseToken = crypto.randomUUID();
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `DELETE FROM kv_webhook_events
         WHERE expires_at_ms <= ?
           AND (status != 'processing' OR lease_expires_at_ms <= ?)`,
        teraz, teraz,
      );
      const obecny = this.sql.exec(
        'SELECT event_type, status, lease_expires_at_ms, expires_at_ms FROM kv_webhook_events WHERE event_id = ?',
        eventId,
      ).toArray()[0];
      if (obecny && obecny.event_type !== eventType) {
        return { status: 'conflict' };
      }
      if (obecny && obecny.expires_at_ms > teraz && obecny.status === 'processed') {
        return { status: 'processed' };
      }
      if (obecny && obecny.status === 'processing' && obecny.lease_expires_at_ms > teraz) {
        return { status: 'processing' };
      }
      // KV nie ma atomowego compare-and-set dla subskrypcji. Serializujemy
      // wszystkie webhooki danego kanału, aby dwa różne eventy nie wykonały
      // równoległego read-modify-write i nie nadpisały metadanych przy tym samym expiry.
      const aktywnyWebhook = this.sql.exec(
        `SELECT event_id FROM kv_webhook_events
         WHERE status = 'processing' AND lease_expires_at_ms > ?
         LIMIT 1`,
        teraz,
      ).toArray()[0];
      if (aktywnyWebhook) return { status: 'processing' };
      this.sql.exec(
        `INSERT INTO kv_webhook_events
          (event_id, event_type, status, lease_token, lease_expires_at_ms, expires_at_ms)
         VALUES (?, ?, 'processing', ?, ?, ?)
         ON CONFLICT(event_id) DO UPDATE SET
           event_type = excluded.event_type,
           status = 'processing',
           lease_token = excluded.lease_token,
           lease_expires_at_ms = excluded.lease_expires_at_ms,
           expires_at_ms = excluded.expires_at_ms`,
        eventId, eventType, leaseToken, teraz + 300_000, teraz + 30 * 24 * 60 * 60 * 1000,
      );
      return { status: 'acquired', leaseToken };
    });
  }

  async odnówWebhookKV({ eventId, leaseToken }) {
    if (typeof eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(eventId)
      || typeof leaseToken !== 'string' || !/^[0-9a-f-]{36}$/i.test(leaseToken)) return false;
    return this.ctx.storage.transactionSync(() => this.sql.exec(
      `UPDATE kv_webhook_events
       SET lease_expires_at_ms = ?
       WHERE event_id = ? AND status = 'processing' AND lease_token = ?
         AND lease_expires_at_ms > ? RETURNING event_id`,
      Date.now() + 300_000, eventId, leaseToken, Date.now(),
    ).toArray().length === 1);
  }

  async zakonczWebhookKV({ eventId, leaseToken }) {
    if (typeof eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(eventId)
      || typeof leaseToken !== 'string' || !/^[0-9a-f-]{36}$/i.test(leaseToken)) return false;
    return this.ctx.storage.transactionSync(() => this.sql.exec(
      `UPDATE kv_webhook_events
       SET status = 'processed', lease_token = NULL, lease_expires_at_ms = NULL,
         expires_at_ms = ?
       WHERE event_id = ? AND status = 'processing' AND lease_token = ?
         AND lease_expires_at_ms > ? RETURNING event_id`,
      Date.now() + 30 * 24 * 60 * 60 * 1000, eventId, leaseToken, Date.now(),
    ).toArray().length === 1);
  }

  async oznaczWebhookKVNieudany({ eventId, leaseToken }) {
    if (typeof eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(eventId)
      || typeof leaseToken !== 'string' || !/^[0-9a-f-]{36}$/i.test(leaseToken)) return false;
    return this.ctx.storage.transactionSync(() => this.sql.exec(
      `UPDATE kv_webhook_events
       SET status = 'failed', lease_token = NULL, lease_expires_at_ms = NULL
       WHERE event_id = ? AND status = 'processing' AND lease_token = ?
         AND lease_expires_at_ms > ? RETURNING event_id`,
      eventId, leaseToken, Date.now(),
    ).toArray().length === 1);
  }


  #stanPreflightMigracji(wpis) {
    if (!wpis) return null;
    let counts;
    try { counts = JSON.parse(wpis.counts_json); } catch { throw new Error('Nieprawidłowy raport preflightu migracji.'); }
    if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
      throw new Error('Nieprawidłowy raport preflightu migracji.');
    }
    return {
      session_id: wpis.session_id,
      broadcaster_id: wpis.broadcaster_id,
      expires_at_ms: wpis.expires_at_ms,
      links_cursor: wpis.links_cursor,
      subscriptions_cursor: wpis.subscriptions_cursor,
      links_complete: wpis.links_complete === 1,
      subscriptions_complete: wpis.subscriptions_complete === 1,
      complete: wpis.links_complete === 1 && wpis.subscriptions_complete === 1,
      counts,
    };
  }

  async utworzPreflightMigracji({ broadcasterId, now = Date.now(), ttlMs = 24 * 60 * 60 * 1000 }) {
    if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)
      || !Number.isSafeInteger(now) || now < 0
      || !Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > 24 * 60 * 60 * 1000) {
      throw new TypeError('Nieprawidłowe parametry sesji preflightu migracji.');
    }
    const sessionId = crypto.randomUUID();
    const counts = {
      links_seen: 0, links_valid: 0, links_skipped: 0,
      links_duplicates: 0, subscriptions_seen: 0, subscriptions_valid: 0,
      subscriptions_skipped: 0, errors: [], errors_truncated: false,
    };
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        'DELETE FROM migration_preflight_ids WHERE session_id IN (SELECT session_id FROM migration_preflight_sessions WHERE expires_at_ms <= ? OR broadcaster_id = ?)',
        now, broadcasterId,
      );
      this.sql.exec(
        'DELETE FROM migration_preflight_sessions WHERE expires_at_ms <= ? OR broadcaster_id = ?',
        now, broadcasterId,
      );
      this.sql.exec(
        'INSERT INTO migration_preflight_sessions (session_id, broadcaster_id, created_at_ms, expires_at_ms, links_cursor, subscriptions_cursor, links_complete, subscriptions_complete, counts_json) VALUES (?, ?, ?, ?, NULL, NULL, 0, 0, ?)',
        sessionId, broadcasterId, now, now + ttlMs, JSON.stringify(counts),
      );
      return this.#stanPreflightMigracji({
        session_id: sessionId, broadcaster_id: broadcasterId, created_at_ms: now,
        expires_at_ms: now + ttlMs, links_cursor: null, subscriptions_cursor: null,
        links_complete: 0, subscriptions_complete: 0, counts_json: JSON.stringify(counts),
      });
    });
  }

  async pobierzPreflightMigracji({ broadcasterId, sessionId, now = Date.now() }) {
    if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)
      || typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)
      || !Number.isSafeInteger(now) || now < 0) return null;
    const wpis = this.sql.exec(
      'SELECT session_id, broadcaster_id, expires_at_ms, links_cursor, subscriptions_cursor, links_complete, subscriptions_complete, counts_json FROM migration_preflight_sessions WHERE session_id = ? AND broadcaster_id = ? AND expires_at_ms > ?',
      sessionId, broadcasterId, now,
    ).toArray()[0];
    return this.#stanPreflightMigracji(wpis);
  }

  async zapiszStronePreflightMigracji({
    broadcasterId, sessionId, kind, inputCursor = null, nextCursor = null,
    complete, summary, identifiers = [], now = Date.now(),
  }) {
    if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)
      || typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)
      || !['links', 'subscriptions'].includes(kind)
      || (inputCursor !== null && (typeof inputCursor !== 'string' || !inputCursor || inputCursor.length > 2048))
      || (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 2048))
      || typeof complete !== 'boolean' || (complete && nextCursor !== null)
      || !summary || typeof summary !== 'object' || Array.isArray(summary)
      || !Array.isArray(summary.errors) || summary.errors.length > 50
      || !Array.isArray(identifiers) || identifiers.length > 12
      || !Number.isSafeInteger(now) || now < 0) {
      throw new TypeError('Nieprawidłowe dane strony preflightu migracji.');
    }
    if (kind !== 'links' && identifiers.length) throw new TypeError('Identyfikatory są dozwolone tylko dla strony linków.');
    for (const item of identifiers) {
      if (!item || typeof item !== 'object'
        || typeof item.source_key !== 'string' || !/^link:discord:\d{17,20}$/.test(item.source_key)
        || typeof item.discord_user_id !== 'string' || !/^\d{17,20}$/.test(item.discord_user_id)
        || typeof item.kick_user_id !== 'string' || !/^\d{1,32}$/.test(item.kick_user_id)) {
        throw new TypeError('Nieprawidłowy identyfikator powiązania w preflight.');
      }
    }
    for (const pole of ['seen', 'valid', 'skipped']) {
      if (!Number.isSafeInteger(summary[pole]) || summary[pole] < 0) {
        throw new TypeError('Nieprawidłowy licznik strony preflightu.');
      }
    }
    if (
      summary.valid + summary.skipped !== summary.seen
      || (kind === 'links' && identifiers.length !== summary.valid)
    ) throw new TypeError('Niespójne liczniki strony preflightu.');
    return this.ctx.storage.transactionSync(() => {
      const wpis = this.sql.exec(
        'SELECT session_id, broadcaster_id, expires_at_ms, links_cursor, subscriptions_cursor, links_complete, subscriptions_complete, counts_json FROM migration_preflight_sessions WHERE session_id = ? AND broadcaster_id = ? AND expires_at_ms > ?',
        sessionId, broadcasterId, now,
      ).toArray()[0];
      const state = this.#stanPreflightMigracji(wpis);
      if (!state) return { status: 'expired' };
      const cursorField = kind === 'links' ? 'links_cursor' : 'subscriptions_cursor';
      const completeField = kind === 'links' ? 'links_complete' : 'subscriptions_complete';
      if (state[completeField]) return { status: 'already_complete', state };
      if (state[cursorField] !== inputCursor) return { status: 'cursor_conflict', state };
      const counts = state.counts;
      let duplicates = 0;
      if (kind === 'links') {
        for (const item of identifiers) {
          const discord = this.sql.exec(
            'SELECT source_key FROM migration_preflight_ids WHERE session_id = ? AND kind = ? AND value = ?',
            sessionId, 'discord', item.discord_user_id,
          ).toArray()[0];
          const kick = this.sql.exec(
            'SELECT source_key FROM migration_preflight_ids WHERE session_id = ? AND kind = ? AND value = ?',
            sessionId, 'kick', item.kick_user_id,
          ).toArray()[0];
          if (discord || kick) {
            duplicates++;
            const reason = discord && kick ? 'duplicate_discord_and_kick_id'
              : discord ? 'duplicate_discord_id' : 'duplicate_kick_id';
            if (counts.errors.length < 50) counts.errors.push({ type: 'link', key: item.source_key, reason });
            else counts.errors_truncated = true;
            continue;
          }
          this.sql.exec(
            'INSERT INTO migration_preflight_ids (session_id, kind, value, source_key) VALUES (?, ?, ?, ?)',
            sessionId, 'discord', item.discord_user_id, item.source_key,
          );
          this.sql.exec(
            'INSERT INTO migration_preflight_ids (session_id, kind, value, source_key) VALUES (?, ?, ?, ?)',
            sessionId, 'kick', item.kick_user_id, item.source_key,
          );
        }
        counts.links_seen += summary.seen;
        counts.links_valid += summary.valid - duplicates;
        counts.links_skipped += summary.skipped + duplicates;
        counts.links_duplicates += duplicates;
      } else {
        counts.subscriptions_seen += summary.seen;
        counts.subscriptions_valid += summary.valid;
        counts.subscriptions_skipped += summary.skipped;
      }
      for (const error of summary.errors) {
        if (counts.errors.length < 50) counts.errors.push(error);
        else counts.errors_truncated = true;
      }
      this.sql.exec(
        `UPDATE migration_preflight_sessions
         SET ${kind === 'links' ? 'links_cursor' : 'subscriptions_cursor'} = ?,
             ${kind === 'links' ? 'links_complete' : 'subscriptions_complete'} = ?,
             counts_json = ?
         WHERE session_id = ? AND broadcaster_id = ?`,
        nextCursor, complete ? 1 : 0, JSON.stringify(counts), sessionId, broadcasterId,
      );
      const updated = this.sql.exec(
        'SELECT session_id, broadcaster_id, expires_at_ms, links_cursor, subscriptions_cursor, links_complete, subscriptions_complete, counts_json FROM migration_preflight_sessions WHERE session_id = ?',
        sessionId,
      ).toArray()[0];
      return { status: 'ok', duplicates, state: this.#stanPreflightMigracji(updated) };
    });
  }

  async pobierzStanCutoveru(broadcasterId) {
    if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)) {
      throw new TypeError('Nieprawidłowy broadcaster ID dla latcha cutoveru.');
    }
    const wpis = this.sql.exec(
      'SELECT broadcaster_id, backend FROM cutover_state WHERE id = 1',
    ).toArray()[0];
    if (!wpis) return null;
    if (wpis.broadcaster_id !== broadcasterId) {
      throw new Error('Durable Object cutoveru jest przypisany do innego kanału Kick.');
    }
    return wpis.backend;
  }

  async pobierzGlobalnyStanCutoveru() {
    const wpis = this.sql.exec(
      'SELECT broadcaster_id, backend FROM cutover_registry WHERE id = 1',
    ).toArray()[0];
    return wpis ? { broadcaster_id: wpis.broadcaster_id, backend: wpis.backend } : null;
  }

  async oznaczGlobalnyCutoverD1(broadcasterId) {
    if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)) {
      throw new TypeError('Nieprawidłowy broadcaster ID dla rejestru cutoveru.');
    }
    return this.ctx.storage.transactionSync(() => {
      const obecny = this.sql.exec(
        'SELECT broadcaster_id, backend FROM cutover_registry WHERE id = 1',
      ).toArray()[0];
      if (obecny && obecny.broadcaster_id !== broadcasterId) {
        throw new Error('Rejestr cutoveru jest trwale przypisany do innego kanału Kick.');
      }
      if (obecny?.backend === 'd1') return true;
      this.sql.exec(
        `INSERT INTO cutover_registry (id, broadcaster_id, backend)
         VALUES (1, ?, 'd1')
         ON CONFLICT(id) DO UPDATE SET backend = 'd1'`,
        broadcasterId,
      );
      return true;
    });
  }

  async oznaczCutoverD1(broadcasterId) {
    if (typeof broadcasterId !== 'string' || !/^[0-9]{1,32}$/.test(broadcasterId)) {
      throw new TypeError('Nieprawidłowy broadcaster ID dla latcha cutoveru.');
    }
    return this.ctx.storage.transactionSync(() => {
      const obecny = this.sql.exec(
        'SELECT broadcaster_id, backend FROM cutover_state WHERE id = 1',
      ).toArray()[0];
      if (obecny && obecny.broadcaster_id !== broadcasterId) {
        throw new Error('Nie można zmienić broadcaster ID przypisanego do latcha cutoveru.');
      }
      if (obecny?.backend === 'd1') return true;
      this.sql.exec(
        `INSERT INTO cutover_state (id, broadcaster_id, backend)
         VALUES (1, ?, 'd1')
         ON CONFLICT(id) DO UPDATE SET backend = 'd1'`,
        broadcasterId,
      );
      return true;
    });
  }

  #sprawdz(token, typ) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) {
      throw new TypeError('Nieprawidłowy token jednorazowy.');
    }
    if (!['oauth-state', 'owner-start', 'link-start'].includes(typ)) {
      throw new TypeError('Nieobsługiwany typ tokena jednorazowego.');
    }
  }
}
