import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { OAuthTokenStore } from '../oauth-token-store.js';

function utworzMagazyn() {
  const dane = new Map();
  const blokady = new Map();
  const limityZadan = new Map();
  const preflightSessions = new Map();
  const preflightIds = new Map();
  const webhookiKV = new Map();
  let tokenyWlasciciela = null;
  let generacjaOAuth = null;
  let generacjaCommitted = null;
  let stanCutoveru = null;
  let stanGlobalnyCutoveru = null;
  let tabelaTokenowUtworzona = false;
  let alarm = null;
  const sql = {
    exec(tekst, ...args) {
      const q = tekst.replace(/\\s+/g, ' ').trim().toUpperCase();
      if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) {
        if (q.includes('OAUTH_CREDENTIALS')) tabelaTokenowUtworzona = true;
        if (q.includes('OAUTH_COMMITTED_GENERATION')) generacjaCommitted ??= 0;
        return { toArray: () => [] };
      }
      if (q.startsWith('DELETE FROM KV_WEBHOOK_EVENTS')) {
        for (const [id, row] of webhookiKV) {
          const expired = row.expires_at_ms <= args[0];
          const staleProcessing = row.status === 'processing' && row.lease_expires_at_ms <= args[1];
          if (expired && (row.status !== 'processing' || staleProcessing)) webhookiKV.delete(id);
        }
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT EVENT_TYPE, STATUS, LEASE_EXPIRES_AT_MS, EXPIRES_AT_MS FROM KV_WEBHOOK_EVENTS')) {
        const row = webhookiKV.get(args[0]);
        return { toArray: () => row ? [{ ...row }] : [] };
      }
      if (q.startsWith('SELECT EVENT_ID FROM KV_WEBHOOK_EVENTS')) {
        const row = [...webhookiKV.entries()].find(([, value]) =>
          value.status === 'processing' && value.lease_expires_at_ms > args[0]);
        return { toArray: () => row ? [{ event_id: row[0] }] : [] };
      }
      if (q.startsWith('INSERT INTO KV_WEBHOOK_EVENTS')) {
        const [event_id, event_type, lease_token, lease_expires_at_ms, expires_at_ms] = args;
        webhookiKV.set(event_id, { event_type, status: 'processing', lease_token, lease_expires_at_ms, expires_at_ms });
        return { toArray: () => [] };
      }
      if (q.startsWith('UPDATE KV_WEBHOOK_EVENTS')) {
        const processed = q.includes("'PROCESSED'");
        if (processed) {
          const [expires_at_ms, event_id, lease_token, now] = args;
          const row = webhookiKV.get(event_id);
          if (!row || row.status !== 'processing' || row.lease_token !== lease_token || row.lease_expires_at_ms <= now) return { toArray: () => [] };
          Object.assign(row, { status: 'processed', lease_token: null, lease_expires_at_ms: null, expires_at_ms });
          return { toArray: () => [{ event_id }] };
        }
        const [event_id, lease_token, now] = args;
        const row = webhookiKV.get(event_id);
        if (!row || row.status !== 'processing' || row.lease_token !== lease_token || row.lease_expires_at_ms <= now) return { toArray: () => [] };
        Object.assign(row, { status: 'failed', lease_token: null, lease_expires_at_ms: null });
        return { toArray: () => [{ event_id }] };
      }
      if (q.startsWith('DELETE FROM MIGRATION_PREFLIGHT_IDS WHERE SESSION_ID IN')) {
        const expired = [...preflightSessions.values()].filter((row) => row.expires_at_ms <= args[0] || row.broadcaster_id === args[1]).map((row) => row.session_id);
        for (const id of expired) for (const key of [...preflightIds.keys()]) if (key.startsWith(`${id}|`)) preflightIds.delete(key);
        return { toArray: () => [] };
      }
      if (q.startsWith('DELETE FROM MIGRATION_PREFLIGHT_SESSIONS')) {
        for (const [id, row] of preflightSessions) if (row.expires_at_ms <= args[0] || row.broadcaster_id === args[1]) preflightSessions.delete(id);
        return { toArray: () => [] };
      }
      if (q.startsWith('INSERT INTO MIGRATION_PREFLIGHT_SESSIONS')) {
        const [session_id, broadcaster_id, created_at_ms, expires_at_ms, counts_json] = args;
        preflightSessions.set(session_id, { session_id, broadcaster_id, created_at_ms, expires_at_ms, links_cursor: null, subscriptions_cursor: null, links_complete: 0, subscriptions_complete: 0, counts_json });
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT SESSION_ID, BROADCASTER_ID, EXPIRES_AT_MS, LINKS_CURSOR, SUBSCRIPTIONS_CURSOR, LINKS_COMPLETE, SUBSCRIPTIONS_COMPLETE, COUNTS_JSON FROM MIGRATION_PREFLIGHT_SESSIONS')) {
        const [sessionId, broadcasterId, now] = args;
        const row = preflightSessions.get(sessionId);
        const matches = row && (args.length === 1 || (row.broadcaster_id === broadcasterId && row.expires_at_ms > now));
        return { toArray: () => matches ? [{ ...row }] : [] };
      }
      if (q.startsWith('SELECT SOURCE_KEY FROM MIGRATION_PREFLIGHT_IDS')) {
        const [sessionId, kind, value] = args;
        const source_key = preflightIds.get(`${sessionId}|${kind}|${value}`);
        return { toArray: () => source_key ? [{ source_key }] : [] };
      }
      if (q.startsWith('INSERT INTO MIGRATION_PREFLIGHT_IDS')) {
        const [sessionId, kind, value, sourceKey] = args;
        const key = `${sessionId}|${kind}|${value}`;
        if (preflightIds.has(key)) throw new Error('UNIQUE constraint failed');
        preflightIds.set(key, sourceKey);
        return { toArray: () => [] };
      }
      if (q.startsWith('UPDATE MIGRATION_PREFLIGHT_SESSIONS')) {
        const [cursor, complete, countsJson, sessionId, broadcasterId] = args;
        const row = preflightSessions.get(sessionId);
        if (!row || row.broadcaster_id !== broadcasterId) return { toArray: () => [] };
        if (q.includes('SET LINKS_CURSOR')) {
          row.links_cursor = cursor;
          row.links_complete = complete;
        } else {
          row.subscriptions_cursor = cursor;
          row.subscriptions_complete = complete;
        }
        row.counts_json = countsJson;
        return { toArray: () => [{ session_id: sessionId }] };
      }
      if (q.startsWith('INSERT INTO OAUTH_GENERATION')) {
        if (q.includes('VALUES (1, 0)')) {
          generacjaOAuth ??= 0;
          return { toArray: () => [] };
        }
        generacjaOAuth = (generacjaOAuth ?? 0) + 1;
        return { toArray: () => [{ generation: generacjaOAuth }] };
      }
      if (q.startsWith('SELECT GENERATION FROM OAUTH_GENERATION')) {
        return { toArray: () => generacjaOAuth == null ? [] : [{ generation: generacjaOAuth }] };
      }
      if (q.startsWith('INSERT INTO OAUTH_COMMITTED_GENERATION')) {
        if (q.includes('SELECT 1, GENERATION FROM OAUTH_GENERATION')) {
          generacjaCommitted = Math.max(generacjaCommitted ?? 0, generacjaOAuth ?? 0);
        } else {
          generacjaCommitted = Math.max(generacjaCommitted ?? 0, Number(args[0]) || 0);
        }
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT GENERATION FROM OAUTH_COMMITTED_GENERATION')) {
        return { toArray: () => generacjaCommitted == null ? [] : [{ generation: generacjaCommitted }] };
      }
      if (q.startsWith('UPDATE OAUTH_COMMITTED_GENERATION')) {
        generacjaCommitted = Math.max(generacjaCommitted ?? 0, Number(args[0]) || 0);
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT BROADCASTER_ID, BACKEND FROM CUTOVER_REGISTRY')) {
        return { toArray: () => stanGlobalnyCutoveru ? [{ ...stanGlobalnyCutoveru }] : [] };
      }
      if (q.startsWith("INSERT INTO CUTOVER_REGISTRY")) {
        if (stanGlobalnyCutoveru && stanGlobalnyCutoveru.broadcaster_id !== args[0]) {
          throw new Error('Rejestr cutoveru jest trwale przypisany do innego kanału Kick.');
        }
        stanGlobalnyCutoveru = { broadcaster_id: args[0], backend: 'd1' };
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT BROADCASTER_ID, BACKEND FROM CUTOVER_STATE')) {
        return { toArray: () => stanCutoveru ? [{ ...stanCutoveru }] : [] };
      }
      if (q.startsWith("INSERT INTO CUTOVER_STATE")) {
        if (stanCutoveru && stanCutoveru.broadcaster_id !== args[0]) {
          throw new Error('Nie można zmienić broadcaster ID przypisanego do latcha cutoveru.');
        }
        stanCutoveru = { broadcaster_id: args[0], backend: 'd1' };
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT ACCESS_TOKEN, REFRESH_TOKEN, EXPIRES_AT FROM OAUTH_CREDENTIALS')) {
        return { toArray: () => tokenyWlasciciela ? [{ ...tokenyWlasciciela }] : [] };
      }
      if (q.startsWith('INSERT INTO OAUTH_CREDENTIALS (ID, ACCESS_TOKEN, REFRESH_TOKEN, EXPIRES_AT) VALUES (1, ?, ?, ?) ON CONFLICT(ID) DO NOTHING')) {
        if (!tokenyWlasciciela) {
          tokenyWlasciciela = { access_token: args[0], refresh_token: args[1], expires_at: args[2] };
          return { toArray: () => [{ id: 1 }] };
        }
        return { toArray: () => [] };
      }
      if (q.startsWith('INSERT INTO OAUTH_CREDENTIALS (ID, ACCESS_TOKEN, REFRESH_TOKEN, EXPIRES_AT) VALUES (1, ?, ?, ?) ON CONFLICT(ID) DO UPDATE SET')) {
        tokenyWlasciciela = { access_token: args[0], refresh_token: args[1], expires_at: args[2] };
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT RESERVATION_ID FROM OAUTH_LOCKS')) {
        const [nazwa, id, teraz] = args;
        const wpis = blokady.get(nazwa);
        return { toArray: () => wpis && wpis.reservation_id === id && wpis.lease_until > teraz
          ? [{ reservation_id: id }] : [] };
      }
      if (q.startsWith('UPDATE OAUTH_CREDENTIALS')) {
        const [access, refresh, expires, poprzedni] = args;
        if (!tokenyWlasciciela || tokenyWlasciciela.refresh_token !== poprzedni) return { toArray: () => [] };
        tokenyWlasciciela = { access_token: access, refresh_token: refresh, expires_at: expires };
        return { toArray: () => [{ id: 1 }] };
      }
      if (q.startsWith('DELETE FROM REQUEST_RATE_LIMITS')) {
        for (const [key, row] of limityZadan) if (row.reset_at_ms <= args[0]) limityZadan.delete(key);
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT REQUEST_COUNT, RESET_AT_MS FROM REQUEST_RATE_LIMITS')) {
        const row = limityZadan.get(args[0]);
        return { toArray: () => row ? [{ ...row }] : [] };
      }
      if (q.startsWith('INSERT INTO REQUEST_RATE_LIMITS')) {
        const [key, resetAt] = args;
        limityZadan.set(key, { request_count: 1, reset_at_ms: resetAt });
        return { toArray: () => [] };
      }
      if (q.startsWith('UPDATE REQUEST_RATE_LIMITS SET REQUEST_COUNT = REQUEST_COUNT + 1')) {
        const row = limityZadan.get(args[0]);
        if (row) row.request_count += 1;
        return { toArray: () => [] };
      }
      if (q.startsWith('INSERT INTO OAUTH_LOCKS')) {
        const [nazwa, id, leaseDo, teraz] = args;
        const obecna = blokady.get(nazwa);
        if (obecna && obecna.lease_until > teraz) return { toArray: () => [] };
        blokady.set(nazwa, { reservation_id: id, lease_until: leaseDo });
        return { toArray: () => [{ lock_name: nazwa }] };
      }
      if (q.startsWith('UPDATE OAUTH_LOCKS')) {
        const [leaseUntil, nazwa, id, teraz] = args;
        const obecna = blokady.get(nazwa);
        if (!obecna || obecna.reservation_id !== id || obecna.lease_until <= teraz) return { toArray: () => [] };
        obecna.lease_until = leaseUntil;
        return { toArray: () => [{ lock_name: nazwa }] };
      }
      if (q.startsWith('DELETE FROM OAUTH_LOCKS')) {
        const [nazwa, id] = args;
        const obecna = blokady.get(nazwa);
        if (!obecna || obecna.reservation_id !== id) return { toArray: () => [] };
        blokady.delete(nazwa);
        return { toArray: () => [{ lock_name: nazwa }] };
      }
      if (q.startsWith('INSERT INTO OAUTH_TOKENS')) {
        const [token, typ, json, wygasa_at] = args;
        if (dane.has(token)) throw new Error('UNIQUE constraint failed');
        dane.set(token, { typ, dane: json, wygasa_at, rezerwacja_id: null, rezerwacja_do: null });
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT TYP, DANE, WYGASA_AT, REZERWACJA_DO')) {
        const wpis = dane.get(args[0]);
        return { toArray: () => wpis ? [{ typ: wpis.typ, dane: wpis.dane, wygasa_at: wpis.wygasa_at, rezerwacja_do: wpis.rezerwacja_do }] : [] };
      }
      if (q.startsWith('DELETE FROM OAUTH_TOKENS WHERE TOKEN = ? AND TYP = ? AND REZERWACJA_ID = ?')) {
        const [token, typ, id, teraz] = args;
        const wpis = dane.get(token);
        if (!wpis || wpis.typ !== typ || wpis.rezerwacja_id !== id || wpis.rezerwacja_do <= teraz) return { toArray: () => [] };
        dane.delete(token);
        return { toArray: () => [{ token }] };
      }
      if (q.startsWith('DELETE FROM OAUTH_TOKENS WHERE TOKEN = ?')) {
        dane.delete(args[0]);
        return { toArray: () => [] };
      }
      if (q.startsWith('DELETE FROM OAUTH_TOKENS WHERE WYGASA_AT <= ?')) {
        for (const [token, wpis] of dane) {
          if (wpis.wygasa_at <= args[0] && (wpis.rezerwacja_do == null || wpis.rezerwacja_do <= args[1])) dane.delete(token);
        }
        return { toArray: () => [] };
      }
      if (q.startsWith('UPDATE OAUTH_TOKENS SET REZERWACJA_ID = ?, REZERWACJA_DO = ?')) {
        const [id, doKiedy, token] = args;
        const wpis = dane.get(token);
        if (wpis) { wpis.rezerwacja_id = id; wpis.rezerwacja_do = doKiedy; }
        return { toArray: () => [] };
      }
      if (q.startsWith('UPDATE OAUTH_TOKENS SET REZERWACJA_ID = NULL')) {
        const [token, typ, id] = args;
        const wpis = dane.get(token);
        if (!wpis || wpis.typ !== typ || wpis.rezerwacja_id !== id) return { toArray: () => [] };
        wpis.rezerwacja_id = null;
        wpis.rezerwacja_do = null;
        return { toArray: () => [{ token }] };
      }
      if (q.startsWith('SELECT MIN(CASE WHEN REZERWACJA_DO')) {
        const wartosci = [...dane.values()].map((x) =>
          x.rezerwacja_do != null && x.rezerwacja_do > args[0] ? x.rezerwacja_do : x.wygasa_at);
        return { toArray: () => [{ najblizsze: wartosci.length ? Math.min(...wartosci) : null }] };
      }
      throw new Error('Nieobsługiwane SQL w teście: ' + tekst);
    },
  };
  const ctx = {
    storage: {
      sql,
      transactionSync(fn) {
        const kopia = structuredClone([...dane.entries()]);
        const kopiaBlokad = structuredClone([...blokady.entries()]);
        const kopiaPreflightSessions = structuredClone([...preflightSessions.entries()]);
        const kopiaPreflightIds = structuredClone([...preflightIds.entries()]);
        const kopiaWebhookiKV = structuredClone([...webhookiKV.entries()]);
        const kopiaTokenow = structuredClone(tokenyWlasciciela);
        const kopiaGeneracjiOAuth = generacjaOAuth;
        const kopiaGeneracjiCommitted = generacjaCommitted;
        const kopiaCutoveru = structuredClone(stanCutoveru);
        const kopiaGlobalnegoCutoveru = structuredClone(stanGlobalnyCutoveru);
        try { return fn(); } catch (error) {
          dane.clear();
          for (const [klucz, wartosc] of kopia) dane.set(klucz, wartosc);
          blokady.clear();
          for (const [klucz, wartosc] of kopiaBlokad) blokady.set(klucz, wartosc);
          preflightSessions.clear();
          for (const [klucz, wartosc] of kopiaPreflightSessions) preflightSessions.set(klucz, wartosc);
          preflightIds.clear();
          for (const [klucz, wartosc] of kopiaPreflightIds) preflightIds.set(klucz, wartosc);
          webhookiKV.clear();
          for (const [klucz, wartosc] of kopiaWebhookiKV) webhookiKV.set(klucz, wartosc);
          tokenyWlasciciela = kopiaTokenow;
          generacjaOAuth = kopiaGeneracjiOAuth;
          generacjaCommitted = kopiaGeneracjiCommitted;
          stanCutoveru = kopiaCutoveru;
          stanGlobalnyCutoveru = kopiaGlobalnegoCutoveru;
          throw error;
        }
      },
      async setAlarm(czas) { alarm = czas; },
      async getAlarm() { return alarm; },
    },
  };
  const magazyn = new OAuthTokenStore(ctx, {});
  return { magazyn, dane, webhookiKV, pobierzAlarm: () => alarm, czyTabelaTokenow: () => tabelaTokenowUtworzona };
}

const token = 'AbCdEfGhIjKlMnOpQrStUvWx';

test('konstruktor tworzy tabelę trwałych tokenów właściciela', () => {
  const { czyTabelaTokenow } = utworzMagazyn();
  assert.equal(czyTabelaTokenow(), true);
});

test('globalny preflight wykrywa duplikaty ID pomiędzy stronami i agreguje raport', async () => {
  const { magazyn } = utworzMagazyn();
  const broadcasterId = '123456789';
  const session = await magazyn.utworzPreflightMigracji({ broadcasterId });
  assert.equal(session.complete, false);

  const pierwsza = await magazyn.zapiszStronePreflightMigracji({
    broadcasterId, sessionId: session.session_id, kind: 'links',
    inputCursor: null, nextCursor: 'cursor-2', complete: false,
    summary: { seen: 1, valid: 1, skipped: 0, errors: [] },
    identifiers: [{
      source_key: 'link:discord:12345678901234567',
      discord_user_id: '12345678901234567', kick_user_id: '987654321',
    }],
  });
  assert.equal(pierwsza.status, 'ok');

  const pozaKolejnoscia = await magazyn.zapiszStronePreflightMigracji({
    broadcasterId, sessionId: session.session_id, kind: 'links',
    inputCursor: 'wrong-cursor', nextCursor: null, complete: true,
    summary: { seen: 0, valid: 0, skipped: 0, errors: [] },
    identifiers: [],
  });
  assert.equal(pozaKolejnoscia.status, 'cursor_conflict');

  const druga = await magazyn.zapiszStronePreflightMigracji({
    broadcasterId, sessionId: session.session_id, kind: 'links',
    inputCursor: 'cursor-2', nextCursor: null, complete: true,
    summary: { seen: 1, valid: 1, skipped: 0, errors: [] },
    identifiers: [{
      source_key: 'link:discord:12345678901234568',
      discord_user_id: '12345678901234568', kick_user_id: '987654321',
    }],
  });
  assert.equal(druga.status, 'ok');
  assert.equal(druga.duplicates, 1);
  assert.equal(druga.state.counts.links_seen, 2);
  assert.equal(druga.state.counts.links_valid, 1);
  assert.equal(druga.state.counts.links_skipped, 1);
  assert.equal(druga.state.counts.links_duplicates, 1);
  assert.equal(druga.state.counts.errors[0].reason, 'duplicate_kick_id');

  const subskrypcje = await magazyn.zapiszStronePreflightMigracji({
    broadcasterId, sessionId: session.session_id, kind: 'subscriptions',
    inputCursor: null, nextCursor: null, complete: true,
    summary: { seen: 0, valid: 0, skipped: 0, errors: [] },
    identifiers: [],
  });
  assert.equal(subskrypcje.status, 'ok');

  const stale = await magazyn.zapiszStronePreflightMigracji({
    broadcasterId, sessionId: session.session_id, kind: 'links',
    inputCursor: 'cursor-2', nextCursor: null, complete: true,
    summary: { seen: 0, valid: 0, skipped: 0, errors: [] },
    identifiers: [],
  });
  assert.equal(stale.status, 'already_complete');
  const state = await magazyn.pobierzPreflightMigracji({ broadcasterId, sessionId: session.session_id });
  assert.equal(state.complete, true);
  assert.equal(await magazyn.pobierzPreflightMigracji({ broadcasterId: '987654321', sessionId: session.session_id }), null);
});

test('sesja globalnego preflightu wygasa i nie może być wznowiona po TTL', async () => {
  const { magazyn } = utworzMagazyn();
  const now = Date.now();
  const session = await magazyn.utworzPreflightMigracji({
    broadcasterId: '123456789', now, ttlMs: 60_000,
  });
  assert.ok(await magazyn.pobierzPreflightMigracji({
    broadcasterId: '123456789', sessionId: session.session_id, now: now + 59_999,
  }));
  assert.equal(await magazyn.pobierzPreflightMigracji({
    broadcasterId: '123456789', sessionId: session.session_id, now: now + 60_000,
  }), null);
});

test('token można zużyć dokładnie jeden raz', async () => {
  const { magazyn } = utworzMagazyn();
  const wartosc = { verifier: 'sekret-pkce', discord_id: '12345678901234567' };
  await magazyn.zapisz(token, 'oauth-state', wartosc, Date.now() + 60_000);
  const wyniki = await Promise.all([
    magazyn.zuzyj(token, 'oauth-state'),
    magazyn.zuzyj(token, 'oauth-state'),
  ]);
  assert.equal(wyniki.filter(Boolean).length, 1);
  assert.deepEqual(wyniki.find(Boolean), wartosc);
});

test('token wygasły jest usuwany i nie może być użyty', async () => {
  const { magazyn } = utworzMagazyn();
  await magazyn.zapisz(token, 'owner-start', { created_at: 1 }, Date.now() + 20);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(await magazyn.zuzyj(token, 'owner-start'), null);
  assert.equal(await magazyn.zuzyj(token, 'owner-start'), null);
});

test('token o innym typie nie jest usuwany i nadal działa pod poprawnym typem', async () => {
  const { magazyn } = utworzMagazyn();
  await magazyn.zapisz(token, 'link-start', { discord_id: '12345678901234567' }, Date.now() + 60_000);
  assert.equal(await magazyn.zuzyj(token, 'oauth-state'), null);
  assert.deepEqual(await magazyn.zuzyj(token, 'link-start'), { discord_id: '12345678901234567' });
});

test('nie pozwala nadpisać istniejącego tokena', async () => {
  const { magazyn } = utworzMagazyn();
  await magazyn.zapisz(token, 'oauth-state', { verifier: 'pierwszy' }, Date.now() + 60_000);
  await assert.rejects(
    magazyn.zapisz(token, 'oauth-state', { verifier: 'drugi' }, Date.now() + 60_000),
    /UNIQUE/,
  );
  assert.deepEqual(await magazyn.zuzyj(token, 'oauth-state'), { verifier: 'pierwszy' });
});

test('odrzuca nieprawidłowe dane wejściowe przed zapisem', async () => {
  const { magazyn } = utworzMagazyn();
  await assert.rejects(magazyn.zapisz('krótki', 'oauth-state', {}, Date.now() + 60_000), /token/);
  await assert.rejects(magazyn.zapisz(token, 'nieznany', {}, Date.now() + 60_000), /typ tokena/);
  await assert.rejects(magazyn.zapisz(token, 'oauth-state', {}, Date.now() - 1), /wygaśnięcia/);
});

test('równoległe callbacki dostają tylko jedną aktywną rezerwację', async () => {
  const { magazyn } = utworzMagazyn();
  await magazyn.zapisz(token, 'oauth-state', { verifier: 'pkce' }, Date.now() + 60_000);
  const rezerwacje = await Promise.all([
    magazyn.zarezerwuj(token, 'oauth-state'),
    magazyn.zarezerwuj(token, 'oauth-state'),
  ]);
  assert.equal(rezerwacje.filter(Boolean).length, 1);
  assert.equal(await magazyn.zarezerwuj(token, 'oauth-state'), null);
});

test('nieudana wymiana kodu zwalnia rezerwację do ponowienia', async () => {
  const { magazyn } = utworzMagazyn();
  await magazyn.zapisz(token, 'oauth-state', { verifier: 'pkce' }, Date.now() + 60_000);
  const pierwsza = await magazyn.zarezerwuj(token, 'oauth-state');
  assert.ok(pierwsza);
  assert.equal(await magazyn.zwolnij(token, 'oauth-state', pierwsza.id), true);
  const druga = await magazyn.zarezerwuj(token, 'oauth-state');
  assert.ok(druga);
  assert.notEqual(druga.id, pierwsza.id);
  assert.deepEqual(druga.dane, { verifier: 'pkce' });
  assert.equal(await magazyn.zakoncz(token, 'oauth-state', druga.id), true);
  assert.equal(await magazyn.zarezerwuj(token, 'oauth-state'), null);
});

test('wygasła rezerwacja może zostać przejęta po upływie lease', async () => {
  const { magazyn } = utworzMagazyn();
  const zegar = Date.now;
  let teraz = zegar();
  Date.now = () => teraz;
  try {
    await magazyn.zapisz(token, 'oauth-state', { verifier: 'pkce' }, teraz + 100_000);
    const pierwsza = await magazyn.zarezerwuj(token, 'oauth-state', 5_000);
    assert.ok(pierwsza);
    teraz += 6_001;
    const druga = await magazyn.zarezerwuj(token, 'oauth-state', 5_000);
    assert.ok(druga);
    assert.notEqual(druga.id, pierwsza.id);
    assert.equal(await magazyn.zakoncz(token, 'oauth-state', pierwsza.id), false);
  } finally {
    Date.now = zegar;
  }
});

test('webhooki KV jednego kanału są serializowane, aby uniknąć równoległych zapisów', async () => {
  const { magazyn } = utworzMagazyn();
  const first = await magazyn.przejmijWebhookKV({
    eventId: 'event-kv-1', eventType: 'channel.subscription.new',
  });
  assert.equal(first.status, 'acquired');

  const concurrent = await magazyn.przejmijWebhookKV({
    eventId: 'event-kv-2', eventType: 'channel.subscription.renewal',
  });
  assert.deepEqual(concurrent, { status: 'processing' });

  assert.equal(await magazyn.zakonczWebhookKV({
    eventId: 'event-kv-1', leaseToken: first.leaseToken,
  }), true);

  const retried = await magazyn.przejmijWebhookKV({
    eventId: 'event-kv-2', eventType: 'channel.subscription.renewal',
  });
  assert.equal(retried.status, 'acquired');
  assert.equal(await magazyn.oznaczWebhookKVNieudany({
    eventId: 'event-kv-2', leaseToken: retried.leaseToken,
  }), true);
});

test('blokada odświeżania dopuszcza tylko jednego właściciela', async () => {
  const { magazyn } = utworzMagazyn();
  const [pierwsza, druga] = await Promise.all([
    magazyn.zarezerwujBlokade('broadcaster', 20_000),
    magazyn.zarezerwujBlokade('broadcaster', 20_000),
  ]);
  assert.equal([pierwsza, druga].filter(Boolean).length, 1);
  const wlasciciel = pierwsza || druga;
  assert.equal(await magazyn.zwolnijBlokade('broadcaster', 'obcy-token'), false);
  assert.equal(await magazyn.zwolnijBlokade('broadcaster', wlasciciel), true);
  assert.ok(await magazyn.zarezerwujBlokade('broadcaster', 20_000));
});

test('limit żądań jest atomowy, odrzuca nadmiar i resetuje się po oknie', async () => {
  const { magazyn } = utworzMagazyn();
  const oryginalnyNow = Date.now;
  let teraz = oryginalnyNow();
  Date.now = () => teraz;
  try {
    const key = 'abcdefghijklmnopqrstuvwx:ljay-live';
    assert.deepEqual(await magazyn.consumujLimitZadania(key, 2, 60_000), { allowed: true, retryAfterMs: 0 });
    assert.deepEqual(await magazyn.consumujLimitZadania(key, 2, 60_000), { allowed: true, retryAfterMs: 0 });
    const blocked = await magazyn.consumujLimitZadania(key, 2, 60_000);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 60_000);
    teraz += 60_001;
    assert.deepEqual(await magazyn.consumujLimitZadania(key, 2, 60_000), { allowed: true, retryAfterMs: 0 });
  } finally {
    Date.now = oryginalnyNow;
  }
});

test('odnowienie blokady wymaga aktywnego właściciela i przedłuża lease', async () => {
  const { magazyn } = utworzMagazyn();
  const zegar = Date.now;
  let teraz = zegar();
  Date.now = () => teraz;
  try {
    const id = await magazyn.zarezerwujBlokade('account-links', 5_000);
    assert.ok(id);
    assert.equal(await magazyn.odnówBlokade('account-links', id, 30_000), true);
    assert.equal(await magazyn.odnówBlokade('account-links', 'obcy-token', 30_000), false);
    teraz += 5_001;
    assert.equal(await magazyn.odnówBlokade('account-links', id, 30_000), true);
    assert.equal(await magazyn.zwolnijBlokade('account-links', id), true);
  } finally {
    Date.now = zegar;
  }
});

test('wygasła blokada odświeżania może zostać bezpiecznie przejęta', async () => {
  const { magazyn } = utworzMagazyn();
  const zegar = Date.now;
  let teraz = zegar();
  Date.now = () => teraz;
  try {
    const pierwsza = await magazyn.zarezerwujBlokade('broadcaster', 5_000);
    assert.ok(pierwsza);
    teraz += 5_001;
    const druga = await magazyn.zarezerwujBlokade('broadcaster', 5_000);
    assert.ok(druga);
    assert.notEqual(druga, pierwsza);
    assert.equal(await magazyn.zwolnijBlokade('broadcaster', pierwsza), false);
    assert.equal(await magazyn.zwolnijBlokade('broadcaster', druga), true);
  } finally {
    Date.now = zegar;
  }
});



test('import tokenów legacy jest atomowy i nie nadpisuje nowszych danych', async () => {
  const { magazyn } = utworzMagazyn();
  const pierwsze = {
    access_token: 'access-v1', refresh_token: 'refresh-v1', expires_at: Date.now() + 60_000,
  };
  const stare = {
    access_token: 'stale-access', refresh_token: 'stale-refresh', expires_at: Date.now() + 30_000,
  };
  assert.deepEqual(await magazyn.zainicjujTokeny(pierwsze), pierwsze);
  assert.deepEqual(await magazyn.zainicjujTokeny(stare), pierwsze);
  assert.deepEqual(await magazyn.pobierzTokeny(), pierwsze);
});

test('rotacja tokena wymaga aktywnej blokady i zgodnego poprzedniego refresh tokena', async () => {
  const { magazyn } = utworzMagazyn();
  const pierwsze = {
    access_token: 'access-v1', refresh_token: 'refresh-v1', expires_at: Date.now() + 60_000,
  };
  await magazyn.zainicjujTokeny(pierwsze);
  const lease = await magazyn.zarezerwujBlokade('broadcaster', 20_000);
  assert.ok(lease);
  const nowe = {
    access_token: 'access-v2', refresh_token: 'refresh-v2', expires_at: Date.now() + 120_000,
  };
  assert.equal(await magazyn.zapiszOdswiezoneTokeny(nowe, 'obcy-lease', 'refresh-v1'), false);
  assert.equal(await magazyn.zapiszOdswiezoneTokeny(nowe, lease, 'stary-refresh'), false);
  assert.equal(await magazyn.zapiszOdswiezoneTokeny(nowe, lease, 'refresh-v1'), true);
  assert.deepEqual(await magazyn.pobierzTokeny(), nowe);
  assert.equal(await magazyn.zapiszOdswiezoneTokeny(pierwsze, lease, 'refresh-v1'), false);
});

test('spóźniony właściciel lease nie może zapisać tokenów po przejęciu blokady', async () => {
  const { magazyn } = utworzMagazyn();
  const zegar = Date.now;
  let teraz = zegar();
  Date.now = () => teraz;
  try {
    const pierwsze = {
      access_token: 'access-v1', refresh_token: 'refresh-v1', expires_at: teraz + 60_000,
    };
    await magazyn.zainicjujTokeny(pierwsze);
    const staryLease = await magazyn.zarezerwujBlokade('broadcaster', 5_000);
    assert.ok(staryLease);
    teraz += 5_001;
    const nowyLease = await magazyn.zarezerwujBlokade('broadcaster', 20_000);
    assert.ok(nowyLease);
    const spoznione = {
      access_token: 'stale-access', refresh_token: 'stale-refresh', expires_at: teraz + 60_000,
    };
    const aktualne = {
      access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_at: teraz + 120_000,
    };
    assert.equal(await magazyn.zapiszOdswiezoneTokeny(spoznione, staryLease, 'refresh-v1'), false);
    assert.equal(await magazyn.zapiszOdswiezoneTokeny(aktualne, nowyLease, 'refresh-v1'), true);
    assert.deepEqual(await magazyn.pobierzTokeny(), aktualne);
  } finally {
    Date.now = zegar;
  }
});

test('niezweryfikowany nowszy start OAuth nie blokuje starszego poprawnego callbacka', async () => {
  const { magazyn } = utworzMagazyn();
  const starsza = await magazyn.nowaGeneracjaOAuth();
  const nowsza = await magazyn.nowaGeneracjaOAuth();
  assert.ok(nowsza > starsza);
  const tokens = { access_token: 'verified-access', refresh_token: 'verified-refresh', expires_at: Date.now() + 120_000 };
  assert.equal(await magazyn.zapiszTokeny(tokens, starsza), true);
  assert.deepEqual(await magazyn.pobierzTokeny(), tokens);
});

test('starszy callback nie nadpisuje nowszej zatwierdzonej autoryzacji', async () => {
  const { magazyn } = utworzMagazyn();
  const starsza = await magazyn.nowaGeneracjaOAuth();
  const nowsza = await magazyn.nowaGeneracjaOAuth();
  const nowe = { access_token: 'new-access', refresh_token: 'new-refresh', expires_at: Date.now() + 120_000 };
  const stare = { access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() + 60_000 };
  assert.equal(await magazyn.zapiszTokeny(nowe, nowsza), true);
  assert.equal(await magazyn.zapiszTokeny(stare, starsza), false);
  assert.deepEqual(await magazyn.pobierzTokeny(), nowe);
});

test('refresh przesuwa committed fence i odrzuca callback rozpoczęty przed rotacją', async () => {
  const { magazyn } = utworzMagazyn();
  const pierwsze = { access_token: 'access-v1', refresh_token: 'refresh-v1', expires_at: Date.now() + 60_000 };
  await magazyn.zainicjujTokeny(pierwsze);
  const pending = await magazyn.nowaGeneracjaOAuth();
  const lease = await magazyn.zarezerwujBlokade('broadcaster', 20_000);
  assert.ok(lease);
  const refreshed = { access_token: 'access-v2', refresh_token: 'refresh-v2', expires_at: Date.now() + 120_000 };
  assert.equal(await magazyn.zapiszOdswiezoneTokeny(refreshed, lease, 'refresh-v1'), true);
  assert.equal(await magazyn.zapiszTokeny({ access_token: 'stale', refresh_token: 'stale', expires_at: Date.now() + 60_000 }, pending), false);
  const next = await magazyn.nowaGeneracjaOAuth();
  assert.ok(next > pending);
  const latest = { access_token: 'access-v3', refresh_token: 'refresh-v3', expires_at: Date.now() + 180_000 };
  assert.equal(await magazyn.zapiszTokeny(latest, next), true);
  assert.deepEqual(await magazyn.pobierzTokeny(), latest);
});

test('zapis tokenów odrzuca nieprawidłowe dane', async () => {
  const { magazyn } = utworzMagazyn();
  await assert.rejects(magazyn.zapiszTokeny({ access_token: 'a', refresh_token: '', expires_at: 1 }), /tokenów/);
  await assert.rejects(magazyn.zainicjujTokeny({ access_token: 'a', refresh_token: 'r', expires_at: 0 }), /tokenów/);
});

test('alarm zachowuje OAuth state z aktywną rezerwacją aż callback ją zakończy', async () => {
  const { magazyn, dane, pobierzAlarm } = utworzMagazyn();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await magazyn.zapisz(token, 'oauth-state', { verifier: 'pkce' }, now + 1_000);
    const rezerwacja = await magazyn.zarezerwuj(token, 'oauth-state', 5_000);
    assert.ok(rezerwacja);

    now += 1_500;
    assert.equal(await magazyn.zarezerwuj(token, 'oauth-state'), null, 'po TTL nie wolno rozpocząć drugiej rezerwacji');
    assert.equal(dane.has(token), true, 'druga próba nie może usunąć aktywnej rezerwacji');

    await magazyn.alarm();
    assert.equal(dane.has(token), true, 'alarm zachowuje token z aktywną rezerwacją');
    assert.equal(pobierzAlarm(), dane.get(token).rezerwacja_do);

    assert.equal(await magazyn.zakoncz(token, 'oauth-state', rezerwacja.id), true);
    assert.equal(dane.has(token), false);
  } finally {
    Date.now = realNow;
  }
});

test('alarm usuwa wygasłe tokeny i ustawia termin kolejnego czyszczenia', async () => {
  const { magazyn, dane, pobierzAlarm } = utworzMagazyn();
  await magazyn.zapisz(token, 'oauth-state', { verifier: 'pkce' }, Date.now() + 60_000);
  const pierwszyAlarm = pobierzAlarm();
  assert.ok(pierwszyAlarm > Date.now());
  await magazyn.zapisz('ZyXwVuTsRqPoNmLkJiHgFeDc', 'link-start', { discord_id: '12345678901234567' }, Date.now() + 120_000);
  assert.equal(pobierzAlarm(), pierwszyAlarm, 'nowy token nie może przesuwać wcześniejszego alarmu');
  await magazyn.alarm();
  assert.equal(dane.size, 2);
});


test('latch cutoveru jest trwały, idempotentny i przypisany do jednego kanału', async () => {
  const { magazyn } = utworzMagazyn();
  assert.equal(await magazyn.pobierzStanCutoveru('123456789'), null);
  assert.equal(await magazyn.oznaczCutoverD1('123456789'), true);
  assert.equal(await magazyn.oznaczCutoverD1('123456789'), true);
  assert.equal(await magazyn.pobierzStanCutoveru('123456789'), 'd1');
  await assert.rejects(magazyn.pobierzStanCutoveru('987654321'), /innego kanału/);
  await assert.rejects(magazyn.oznaczCutoverD1('987654321'), /przypisanego do latcha/);
});

test('globalny rejestr cutoveru jest trwały, idempotentny i nie pozwala zmienić kanału', async () => {
  const { magazyn } = utworzMagazyn();
  assert.equal(await magazyn.pobierzGlobalnyStanCutoveru(), null);
  assert.equal(await magazyn.oznaczGlobalnyCutoverD1('123456789'), true);
  assert.equal(await magazyn.oznaczGlobalnyCutoverD1('123456789'), true);
  assert.deepEqual(await magazyn.pobierzGlobalnyStanCutoveru(), {
    broadcaster_id: '123456789',
    backend: 'd1',
  });
  await assert.rejects(
    magazyn.oznaczGlobalnyCutoverD1('987654321'),
    /trwale przypisany do innego kanału/,
  );
});

test('latch cutoveru jest izolowany między instancjami kanałów', async () => {
  const kanalA = utworzMagazyn().magazyn;
  const kanalB = utworzMagazyn().magazyn;
  await kanalA.oznaczCutoverD1('111111111');
  assert.equal(await kanalA.pobierzStanCutoveru('111111111'), 'd1');
  assert.equal(await kanalB.pobierzStanCutoveru('222222222'), null);
});

test('zuzyj nie zwraca danych, jeśli lease wygasł przed zatwierdzeniem', async () => {
  const { magazyn } = utworzMagazyn();
  const zegar = Date.now;
  let teraz = zegar();
  Date.now = () => teraz;
  try {
    await magazyn.zapisz(token, 'oauth-state', { verifier: 'pkce' }, teraz + 60_000);
    const zakoncz = magazyn.zakoncz.bind(magazyn);
    magazyn.zakoncz = async (...args) => {
      teraz += 31_000;
      return zakoncz(...args);
    };
    assert.equal(await magazyn.zuzyj(token, 'oauth-state'), null);
  } finally {
    Date.now = zegar;
  }
});


test('retencja usuwa wygasłe, porzucone webhooki processing, ale nie aktywne lease', async () => {
  const { magazyn, webhookiKV } = utworzMagazyn();
  const zegar = Date.now;
  const teraz = zegar();
  Date.now = () => teraz;
  try {
    webhookiKV.set('abandoned-expired', {
      event_type: 'channel.subscription.new',
      status: 'processing',
      lease_token: 'expired-lease',
      lease_expires_at_ms: teraz - 1,
      expires_at_ms: teraz - 1,
    });
    webhookiKV.set('abandoned-retained', {
      event_type: 'channel.subscription.new',
      status: 'processing',
      lease_token: 'retained-lease',
      lease_expires_at_ms: teraz - 1,
      expires_at_ms: teraz + 60_000,
    });
    const result = await magazyn.przejmijWebhookKV({
      eventId: 'fresh-retention-event',
      eventType: 'channel.subscription.new',
    });
    assert.equal(result.status, 'acquired');
    assert.equal(webhookiKV.has('abandoned-expired'), false);
    assert.equal(webhookiKV.has('abandoned-retained'), true);

    webhookiKV.set('active-lease', {
      event_type: 'channel.subscription.new',
      status: 'processing',
      lease_token: 'active-lease-token',
      lease_expires_at_ms: teraz + 60_000,
      expires_at_ms: teraz - 1,
    });
    const blocked = await magazyn.przejmijWebhookKV({
      eventId: 'another-fresh-event',
      eventType: 'channel.subscription.new',
    });
    assert.deepEqual(blocked, { status: 'processing' });
    assert.equal(webhookiKV.has('active-lease'), true);
  } finally {
    Date.now = zegar;
  }
});
