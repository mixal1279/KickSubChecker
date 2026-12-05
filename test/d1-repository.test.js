import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { utworzRepozytoriumD1 } from '../d1-repository.js';

function utworzFakeD1({ zmiany = 1, pierwszy = null, wiersze = [] } = {}) {
  const wywolania = [];
  const db = {
    wywolania,
    prepare(sql) {
      return {
        sql,
        bind(...args) {
          return {
            sql, args,
            async run() {
              wywolania.push({ typ: 'run', sql, args });
              return { success: true, meta: { changes: zmiany } };
            },
            async first() {
              wywolania.push({ typ: 'first', sql, args });
              return pierwszy;
            },
            async all() {
              wywolania.push({ typ: 'all', sql, args });
              return { success: true, results: wiersze };
            },
          };
        },
      };
    },
    async batch(polecenia) {
      wywolania.push({ typ: 'batch', polecenia });
      return polecenia.map((_, i) => ({
        success: true,
        meta: { changes: zmiany },
        results: i === polecenia.length - 1 && pierwszy ? [pierwszy] : [],
      }));
    },
  };
  return db;
}

test('repozytorium wymaga poprawnego bindingu D1', () => {
  assert.throws(() => utworzRepozytoriumD1(null), /binding D1/);
});

test('zapis kanału nie aktualizuje rekordu, gdy nazwa się nie zmieniła', async () => {
  const db = utworzFakeD1({ zmiany: 0 });
  const repo = utworzRepozytoriumD1(db);

  await repo.zapiszKanal({ broadcasterId: '12345', username: 'TestChannel' });

  assert.equal(db.wywolania.length, 1);
  assert.match(db.wywolania[0].sql, /ON CONFLICT\(broadcaster_id\) DO UPDATE/);
  assert.match(db.wywolania[0].sql, /WHERE channels\.broadcaster_username IS NOT excluded\.broadcaster_username/);
  assert.deepEqual(db.wywolania[0].args.slice(0, 2), ['12345', 'TestChannel']);
});

test('łączenie kont jest wykonywane w jednej paczce D1', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);

  await repo.polaczKonto({
    broadcasterId: '12345',
    discordUserId: '23456',
    kickUserId: '34567',
    kickUsername: 'PrzykladowyNick',
  });

  const paczka = db.wywolania.find((x) => x.typ === 'batch');
  assert.ok(paczka);
  assert.equal(paczka.polecenia.length, 7);
  assert.match(paczka.polecenia[0].sql, /INSERT INTO role_grants/);
  assert.match(paczka.polecenia[0].sql, /pending_revoke/);
  for (const statement of paczka.polecenia.filter((item) => /INSERT INTO role_grants/.test(item.sql))) {
    assert.ok(statement.sql.includes('role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ?'));
    assert.equal(statement.sql.split('?').length - 1, statement.args.length);
  }
  assert.match(paczka.polecenia[0].sql, /JOIN guild_configs/);
  assert.match(paczka.polecenia[1].sql, /DELETE FROM account_links/);
  assert.match(paczka.polecenia[2].sql, /INSERT INTO account_links/);
  assert.match(paczka.polecenia[3].sql, /UPDATE subscriptions/);
  assert.match(paczka.polecenia[3].sql, /EXISTS/);
  assert.match(paczka.polecenia[3].sql, /COUNT\(DISTINCT kick_user_id\)/);
  assert.match(paczka.polecenia[4].sql, /SET kick_username = \?, updated_at_ms = \?/);
  assert.match(paczka.polecenia[4].sql, /WHERE broadcaster_id = \? AND kick_user_id = \?/);
  assert.deepEqual(paczka.polecenia[4].args.slice(0, 1), ['PrzykladowyNick']);
  assert.match(paczka.polecenia[5].sql, /INSERT INTO role_grants/);
  assert.match(paczka.polecenia[5].sql, /pending_grant/);
  assert.match(paczka.polecenia[5].sql, /sub\.expires_at_ms > \?/);
  assert.match(paczka.polecenia[5].sql, /sub\.source IN/);
  assert.match(paczka.polecenia[6].sql, /INSERT INTO audit_log/);
});

test('odłączanie zapisuje trwały revoke przed usunięciem powiązania w jednym batchu', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);

  const unlinked = await repo.odlaczKonto({ broadcasterId: '12345', discordUserId: '23456', expectedKickUserId: '34567' });
  assert.equal(unlinked, true);

  const batch = db.wywolania.find((x) => x.typ === 'batch');
  assert.ok(batch);
  assert.equal(batch.polecenia.length, 3);
  assert.match(batch.polecenia[0].sql, /INSERT INTO role_grants/);
  assert.match(batch.polecenia[0].sql, /pending_revoke/);
  assert.ok(batch.polecenia[0].sql.includes('role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ?'));
  assert.equal(batch.polecenia[0].sql.split('?').length - 1, batch.polecenia[0].args.length);
  assert.match(batch.polecenia[0].sql, /JOIN guild_configs/);
  assert.match(batch.polecenia[0].sql, /al.kick_user_id = \\?/);
  assert.match(batch.polecenia[1].sql, /INSERT INTO audit_log/);
  assert.match(batch.polecenia[1].sql, /FROM account_links/);
  assert.match(batch.polecenia[2].sql, /DELETE FROM account_links/);
  assert.match(batch.polecenia[2].sql, /kick_user_id = \\?/);
});

test('zmiana konfiguracji roli zachowuje aktywne lease starych i nowych grantów', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.ustawRole({
    broadcasterId: '12345', guildId: '23456', roleId: '34567', actorId: '45678',
  });
  const batch = db.wywolania.find((item) => item.typ === 'batch');
  assert.ok(batch);
  const grantStatements = batch.polecenia.filter((item) => /INSERT INTO role_grants/.test(item.sql));
  assert.equal(grantStatements.length, 2);
  for (const statement of grantStatements) {
    assert.ok(statement.sql.includes('role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ?'));
    assert.equal(statement.sql.split('?').length - 1, statement.args.length);
  }
});

test('unlink z przestarzałym Kick ID nie usuwa nowego powiązania po relinku', async () => {
  const db = utworzFakeD1({ zmiany: 0 });
  const repo = utworzRepozytoriumD1(db);
  const unlinked = await repo.odlaczKonto({
    broadcasterId: '12345', discordUserId: '23456', expectedKickUserId: '999999',
  });
  assert.equal(unlinked, false);
  const batch = db.wywolania[0];
  assert.match(batch.polecenia[0].sql, /al.kick_user_id = \\?/);
  assert.match(batch.polecenia[1].sql, /kick_user_id = \\?/);
  assert.match(batch.polecenia[2].sql, /kick_user_id = \\?/);
});

test('odrzuca niepoprawne ID i nick przed wykonaniem SQL', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);

  await assert.rejects(
    repo.polaczKonto({
      broadcasterId: '123',
      discordUserId: 'abc',
      kickUserId: '345',
      kickUsername: 'nick',
    }),
    /ID użytkownika Discord/,
  );
  await assert.rejects(
    repo.zapiszSubskrypcje({
      broadcasterId: '123',
      kickUsername: 'nick ze spacją',
      expiresAtMs: Date.now() + 60_000,
      source: 'channel.subscription.new',
    }),
    /nick Kick/,
  );
  assert.equal(db.wywolania.length, 0);
});

test('brak rekordu subskrypcji zwraca unknown, a nie inactive', async () => {
  const db = utworzFakeD1({ pierwszy: null });
  const repo = utworzRepozytoriumD1(db);
  const status = await repo.sprawdzSubskrypcje({
    broadcasterId: '12345',
    kickUsername: 'Nick',
  });
  assert.deepEqual(status, { status: 'unknown', subscribed: null, expires_at_ms: null });
});

test('sam nick Kick nigdy nie potwierdza subskrypcji ani nie wykonuje zapytania do D1', async () => {
  const db = utworzFakeD1({
    pierwszy: {
      kick_username: 'Nick',
      expires_at_ms: Date.now() + 60_000,
      source: 'channel.subscription.new',
    },
  });
  const repo = utworzRepozytoriumD1(db);
  const status = await repo.sprawdzSubskrypcje({
    broadcasterId: '12345',
    kickUsername: 'Nick',
  });
  assert.deepEqual(status, { status: 'unknown', subscribed: null, expires_at_ms: null });
  assert.equal(db.wywolania.length, 0);
});

test('legacy_unknown i nieznane źródło nigdy nie potwierdzają statusu subskrypcji', async () => {
  for (const source of ['legacy_unknown', null, 'unrecognized-source']) {
    const db = utworzFakeD1({
      pierwszy: {
        kick_username: 'Nick',
        expires_at_ms: Date.now() + 60_000,
        source,
      },
    });
    const repo = utworzRepozytoriumD1(db);
    const status = await repo.sprawdzSubskrypcje({
      broadcasterId: '12345',
      kickUsername: 'Nick',
    });
    assert.deepEqual(status, { status: 'unknown', subscribed: null, expires_at_ms: null });
  }
});

test('uzgadnianie tworzy intencję revoke dla braku aktywnej subskrypcji i nie ufa legacy_unknown', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.uzgodnijRoleSubskrybentow({ broadcasterId: '12345', teraz: 2_000_000 });
  const sql = db.wywolania[0].sql;
  assert.match(sql, /INSERT INTO role_grants/);
  assert.match(sql, /THEN 'pending_grant' ELSE 'pending_revoke'/);
  assert.match(sql, /THEN 'grant' ELSE 'revoke'/);
  assert.match(sql, /expires_at_ms > \?/);
  assert.match(sql, /source IN/);
  assert.match(sql, /WHERE role_grants.desired_state IS NOT excluded.desired_state/);
  assert.ok(sql.includes('role_grants.lease_token IS NOT NULL AND role_grants.lease_expires_at_ms > ?'));
  assert.equal(sql.split('?').length - 1, db.wywolania[0].args.length, 'Każdy placeholder SQL musi mieć dokładnie jeden bind.');
  assert.deepEqual(db.wywolania[0].args, [2_000_000, 2_000_000, 2_000_000, 2_000_000, '12345', 2_000_000, 2_000_000]);
});

test('targeted reconcile is scoped to the current link, guild role and trusted subscription', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  const changed = await repo.uzgodnijRoleSubskrybenta({
    broadcasterId: '12345', guildId: '23456', discordUserId: '34567', teraz: 9000,
  });
  assert.equal(changed, 1);
  const sql = db.wywolania[0].sql;
  assert.match(sql, /UPDATE role_grants/);
  assert.match(sql, /role_id = \(/);
  assert.match(sql, /FROM guild_configs gc/);
  assert.match(sql, /FROM account_links al/);
  assert.match(sql, /sub\.expires_at_ms > \?/);
  assert.match(sql, /source IN/);
  assert.match(sql, /desired_state <> CASE WHEN EXISTS/);
  assert.ok(sql.includes('lease_token IS NOT NULL AND lease_expires_at_ms > ?'));
  assert.equal((sql.match(/\?/g) || []).length, db.wywolania[0].args.length, 'Każdy placeholder SQL musi mieć dokładnie jeden bind.');
  assert.deepEqual(db.wywolania[0].args, [9000, 9000, 9000, 9000, 9000, '12345', '23456', '34567', 9000]);
});

test('wake po ponownym dołączeniu wznowi grant dla aktualnego członka i serwera', async () => {
  const db = utworzFakeD1({ zmiany: 2 });
  const repo = utworzRepozytoriumD1(db);
  const woken = await repo.obudzZadaniaRoli({
    broadcasterId: '12345', guildId: '23456', discordUserId: '34567', teraz: 9000,
  });
  assert.equal(woken, 2);
  assert.match(db.wywolania[0].sql, /desired_state = 'grant'/);
  assert.match(db.wywolania[0].sql, /status IN/);
  assert.match(db.wywolania[0].sql, /next_retry_at_ms = 0/);
  assert.match(db.wywolania[0].sql, /attempt_count = 0/);
  assert.match(db.wywolania[0].sql, /last_error = NULL/);
  assert.match(db.wywolania[0].sql, /operation_generation = operation_generation \+ 1/);
  assert.deepEqual(db.wywolania[0].args, [9000, '12345', '23456', '34567']);
});

test('pobieranie kolejki ról filtruje due work, wygasłe lease i używa keyset', async () => {
  const db = utworzFakeD1({ wiersze: [{ id: 8, desired_state: 'revoke' }] });
  const repo = utworzRepozytoriumD1(db);
  const rows = await repo.pobierzOczekujaceRole({ broadcasterId: '12345', limit: 20, afterId: 7, teraz: 1000 });
  assert.equal(rows.length, 1);
  assert.match(db.wywolania[0].sql, /next_retry_at_ms <= \?/);
  assert.match(db.wywolania[0].sql, /lease_expires_at_ms <= \?/);
  assert.match(db.wywolania[0].sql, /id > \?/);
  assert.doesNotMatch(db.wywolania[0].sql, /OFFSET/i);
  assert.deepEqual(db.wywolania[0].args, ['12345', 1000, 1000, 7, 20]);
});

test('claim zadania roli jest ograniczony do kanału i fenced przez generację oraz wygaśnięcie lease', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  const claimed = await repo.przejmijZadanieRoli({
    broadcasterId: '12345', id: 12, generation: 4, leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    leaseMs: 60_000, teraz: 5000,
  });
  assert.equal(claimed, true);
  assert.match(db.wywolania[0].sql, /WHERE broadcaster_id = \? AND id = \? AND operation_generation/);
  assert.match(db.wywolania[0].sql, /lease_token IS NULL OR lease_expires_at_ms/);
  assert.match(db.wywolania[0].sql, /active.discord_user_id = role_grants.discord_user_id/);
  assert.match(db.wywolania[0].sql, /revoke_task.desired_state = 'revoke'/);
  assert.deepEqual(db.wywolania[0].args, [
    'abcdefghijklmnopqrstuvwx123456', 65000, 5000, '12345', 12, 4, 5000, 5000, 5000,
  ]);
});

test('heartbeat lease jest ograniczony do kanału, zadania, generacji, tokena i niewygasłego lease', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);

  const renewed = await repo.odnowLeaseZadaniaRoli({
    broadcasterId: '12345',
    id: 12,
    generation: 4,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    leaseMs: 60_000,
    teraz: 5_000,
  });

  assert.equal(renewed, true);
  assert.equal(db.wywolania.length, 1);
  assert.match(db.wywolania[0].sql, /WHERE broadcaster_id = \? AND id = \? AND operation_generation = \? AND lease_token = \?/);
  assert.match(db.wywolania[0].sql, /lease_expires_at_ms > \?/);
  assert.match(db.wywolania[0].sql, /status IN \('pending_grant', 'pending_revoke', 'retry'\)/);
  assert.deepEqual(db.wywolania[0].args, [
    65_000, 5_000, '12345', 12, 4,
    'abcdefghijklmnopqrstuvwx123456', 5_000,
  ]);
});

test('heartbeat lease zwraca false dla utraconego lease i odrzuca błędne dane', async () => {
  const db = utworzFakeD1({ zmiany: 0 });
  const repo = utworzRepozytoriumD1(db);
  const input = {
    broadcasterId: '12345', id: 12, generation: 4,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456', leaseMs: 60_000, teraz: 5_000,
  };

  assert.equal(await repo.odnowLeaseZadaniaRoli(input), false);
  await assert.rejects(repo.odnowLeaseZadaniaRoli({ ...input, broadcasterId: '' }), /ID kanału Kick/);
  await assert.rejects(repo.odnowLeaseZadaniaRoli({ ...input, generation: 0 }), /odnowienia lease/);
  await assert.rejects(repo.odnowLeaseZadaniaRoli({ ...input, leaseToken: 'wrong' }), /odnowienia lease/);
  await assert.rejects(repo.odnowLeaseZadaniaRoli({ ...input, leaseMs: 4_999 }), /odnowienia lease/);
});

test('wynik zadania roli zapisuje status i audyt tylko dla zgodnego lease/generacji', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  const saved = await repo.zakonczZadanieRoli({
    broadcasterId: '123456789',
    id: 12, generation: 4, leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    status: 'revoked', teraz: 9000,
  });
  assert.equal(saved, true);
  const batch = db.wywolania[0];
  assert.equal(batch.typ, 'batch');
  assert.equal(batch.polecenia.length, 2);
  assert.match(batch.polecenia[0].sql, /INSERT INTO audit_log/);
  assert.match(batch.polecenia[0].sql, /role_grant/);
  assert.match(batch.polecenia[0].sql, /operation_generation = \\?/);
  assert.match(batch.polecenia[0].sql, /lease_token = \\?/);
  assert.match(batch.polecenia[0].sql, /lease_expires_at_ms > \\?/);
  assert.match(batch.polecenia[1].sql, /UPDATE role_grants/);
  assert.match(batch.polecenia[1].sql, /desired_state = 'revoke'/);
  assert.deepEqual(batch.polecenia[1].args, [
    'revoked', 'revoked', 'revoked', 0, null,
    'revoked', 9000, 'revoked', 9000, 0, 'revoked', 0, 'revoked', 9000, 9000,
    '123456789', 12, 4, 'abcdefghijklmnopqrstuvwx123456', 9000, 'revoked', 'revoked', 'revoked',
  ]);
});

test('błędy Discord są redagowane przed zapisem w role_grants i audit_log', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zakonczZadanieRoli({
    broadcasterId: '123456789',
    id: 12, generation: 4, leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    status: 'retry', lastError: 'Bearer secret123 access_token=private-token',
    nextRetryAtMs: 12000, teraz: 9000,
  });
  const batch = db.wywolania[0];
  const metadata = JSON.parse(batch.polecenia[0].args[1]);
  assert.equal(metadata.last_error, 'Bearer [redacted] access_token=[redacted]');
  assert.equal(batch.polecenia[1].args[4], 'Bearer [redacted] access_token=[redacted]');
});

test('zwolnienie lease jest możliwe tylko dla nowszej generacji i zapisuje audyt', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  const released = await repo.zwolnijStaleLeaseRoli({
    broadcasterId: '12345', id: 12, generation: 4,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456', teraz: 9000,
  });
  assert.equal(released, true);
  const batch = db.wywolania[0];
  assert.equal(batch.polecenia.length, 2);
  assert.match(batch.polecenia[0].sql, /role_grant\.stale_lease_released/);
  assert.match(batch.polecenia[0].sql, /operation_generation <>/);
  assert.match(batch.polecenia[1].sql, /lease_token =/);
  assert.match(batch.polecenia[1].sql, /operation_generation <> \\?/);
  assert.deepEqual(batch.polecenia[1].args, [
    9000, '12345', 12, 4, 'abcdefghijklmnopqrstuvwx123456', 9000,
  ]);
});

test('ambiguous retry retains the member lease through a bounded quarantine window', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zakonczZadanieRoli({
    broadcasterId: '123456789',
    id: 12, generation: 4, leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    status: 'retry', nextRetryAtMs: 10000, leaseHoldMs: 120000, teraz: 9000,
  });
  const batch = db.wywolania[0];
  const metadata = JSON.parse(batch.polecenia[0].args[1]);
  assert.equal(metadata.lease_hold_ms, 120000);
  assert.match(batch.polecenia[1].sql, /lease_token = CASE WHEN/);
  assert.match(batch.polecenia[1].sql, /lease_expires_at_ms = CASE WHEN/);
  assert.equal(batch.polecenia[1].args[13], 129000);
});

test('spóźniony wynik nie zapisuje audytu ani stanu bez aktywnego lease', async () => {
  const db = utworzFakeD1({ zmiany: 0 });
  const repo = utworzRepozytoriumD1(db);
  const saved = await repo.zakonczZadanieRoli({
    broadcasterId: '123456789',
    id: 12, generation: 3, leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    status: 'revoked', teraz: 9000,
  });
  assert.equal(saved, false);
  assert.match(db.wywolania[0].polecenia[0].sql, /lease_token = \\?/);
  assert.match(db.wywolania[0].polecenia[1].sql, /operation_generation = \\?/);
});


test('paginacja powiązań D1 używa stabilnego kursora keyset', async () => {
  const db = utworzFakeD1({ wiersze: [{
    discord_user_id: '34567', kick_user_id: '45678', kick_username: 'Nick',
  }] });
  const repo = utworzRepozytoriumD1(db);

  const page = await repo.pobierzPowiazania({
    broadcasterId: '12345', limit: 1000, afterDiscordUserId: '23456',
  });

  assert.equal(page.length, 1);
  const query = db.wywolania[0];
  assert.match(query.sql, /discord_user_id > \?/);
  assert.doesNotMatch(query.sql, /OFFSET/i);
  assert.deepEqual(query.args, ['12345', '23456', 1000]);
});

test('pobieranie roli jest ograniczone do kanału i serwera', async () => {
  const db = utworzFakeD1({ pierwszy: { subscriber_role_id: '98765' } });
  const repo = utworzRepozytoriumD1(db);
  assert.equal(await repo.pobierzRole({ broadcasterId: '12345', guildId: '23456' }), '98765');
  assert.deepEqual(db.wywolania[0].args, ['12345', '23456']);
});

test('nowy webhook otrzymuje unikalny lease fencing token', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  const przejecie = await repo.przejmijWebhook({
    broadcasterId: '12345',
    eventId: 'event-lease-1',
    eventType: 'channel.subscription.new',
  });
  assert.equal(przejecie.status, 'acquired');
  assert.match(przejecie.leaseToken, /^[0-9a-f-]{36}$/i);
  assert.equal(db.wywolania.length, 1);
  assert.match(db.wywolania[0].sql, /lease_token/);
  assert.match(db.wywolania[0].sql, /lease_expires_at_ms/);
  assert.match(db.wywolania[0].sql, /julianday\('now'\)/);
});

test('oznaczenie webhooka jako failed wymaga aktywnego tokena lease', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.oznaczWebhookNieudany({
    broadcasterId: '12345',
    eventId: 'event-lease-2',
    leaseToken: '123e4567-e89b-12d3-a456-426614174000',
  });
  assert.match(db.wywolania[0].sql, /lease_token = \?/);
  assert.match(db.wywolania[0].sql, /lease_expires_at_ms >/);
  assert.match(db.wywolania[0].sql, /lease_token = NULL/);
});

test('duplikat webhooka bez widocznego rekordu nie jest uznawany za przetworzony', async () => {
  const db = utworzFakeD1({ zmiany: 0 });
  const repo = utworzRepozytoriumD1(db);
  const przejecie = await repo.przejmijWebhook({
    broadcasterId: '12345',
    eventId: 'event-1',
    eventType: 'channel.subscription.new',
  });
  assert.deepEqual(przejecie, { status: 'processing' });
  assert.equal(db.wywolania.length, 2);
  assert.match(db.wywolania[1].sql, /SELECT event_type, status/);
});

test('przetworzony webhook zwraca stan processed', async () => {
  const db = utworzFakeD1({
    zmiany: 0,
    pierwszy: { event_type: 'channel.subscription.new', status: 'processed' },
  });
  const repo = utworzRepozytoriumD1(db);
  const przejecie = await repo.przejmijWebhook({
    broadcasterId: '12345',
    eventId: 'event-processed',
    eventType: 'channel.subscription.new',
  });
  assert.deepEqual(przejecie, { status: 'processed' });
  assert.equal(db.wywolania.length, 2);
});

test('aktywny webhook zwraca processing zamiast fałszywego potwierdzenia 200', async () => {
  const db = utworzFakeD1({
    zmiany: 0,
    pierwszy: { event_type: 'channel.subscription.new', status: 'processing' },
  });
  const repo = utworzRepozytoriumD1(db);
  const przejecie = await repo.przejmijWebhook({
    broadcasterId: '12345',
    eventId: 'event-processing',
    eventType: 'channel.subscription.new',
  });
  assert.deepEqual(przejecie, { status: 'processing' });
  assert.equal(db.wywolania.length, 3);
  assert.match(db.wywolania[2].sql, /event_type = \?/);
});

test('ponowne użycie ID webhooka dla innego typu zwraca conflict', async () => {
  const db = utworzFakeD1({
    zmiany: 0,
    pierwszy: { event_type: 'channel.subscription.new', status: 'processed' },
  });
  const repo = utworzRepozytoriumD1(db);
  const przejecie = await repo.przejmijWebhook({
    broadcasterId: '12345',
    eventId: 'event-conflict',
    eventType: 'channel.subscription.renewal',
  });
  assert.deepEqual(przejecie, { status: 'conflict' });
  assert.equal(db.wywolania.length, 2);
});

test('wyszukiwanie subskrypcji po ID nie wymaga nicku', async () => {
  const db = utworzFakeD1({ pierwszy: {
    kick_username: 'Nick-Z-Myslnikiem',
    expires_at_ms: Date.now() + 60_000,
    source: 'gift',
  } });
  const repo = utworzRepozytoriumD1(db);
  const status = await repo.sprawdzSubskrypcje({
    broadcasterId: '12345',
    kickUserId: '34567',
  });
  assert.equal(status.status, 'active');
  assert.equal(status.username, 'Nick-Z-Myslnikiem');
  assert.deepEqual(db.wywolania[0].args, ['12345', '34567']);
  assert.match(db.wywolania[0].sql, /kick_user_id = \?/);
  assert.doesNotMatch(db.wywolania[0].sql, /\bOR\b/);
});

test('brak rekordu po ID nie powoduje fallbacku na nick', async () => {
  const db = utworzFakeD1({ pierwszy: null });
  const repo = utworzRepozytoriumD1(db);
  const status = await repo.sprawdzSubskrypcje({
    broadcasterId: '12345',
    kickUserId: '34567',
    kickUsername: 'Nick-Z-Myslnikiem',
  });
  assert.equal(status.status, 'unknown');
  assert.deepEqual(db.wywolania[0].args, ['12345', '34567']);
  assert.doesNotMatch(db.wywolania[0].sql, /\bOR\b/);
});

test('sam nick nie uruchamia zapytania o subskrypcję', async () => {
  const db = utworzFakeD1({ pierwszy: null });
  const repo = utworzRepozytoriumD1(db);
  const status = await repo.sprawdzSubskrypcje({
    broadcasterId: '12345',
    kickUsername: 'Nick-Z-Myslnikiem',
  });
  assert.deepEqual(status, { status: 'unknown', subscribed: null, expires_at_ms: null });
  assert.equal(db.wywolania.length, 0);
});

test('subskrypcja bez Kick ID trafia do osobnego klucza niezweryfikowanego', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zapiszSubskrypcje({
    broadcasterId: '12345', kickUsername: 'ReusedNick',
    expiresAtMs: 2_000_000, source: 'channel.subscription.new',
  });
  const sql = db.wywolania[0].polecenia.at(-1);
  assert.match(sql.args[1], /^name:reusednick:unverified:/);
  assert.equal(sql.args[2], null);
});

test('webhook bez Kick ID zachowuje obserwację pod kluczem eventu', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zakonczWebhook({
    broadcasterId: '12345', eventId: 'event-no-id',
    leaseToken: '123e4567-e89b-12d3-a456-426614174000',
    subscriptions: [{
      kickUsername: 'ReusedNick', expiresAtMs: 2_000_000,
      source: 'channel.subscription.new',
    }],
  });
  const insert = db.wywolania[0].polecenia[1];
  assert.equal(insert.args[1], 'name:reusednick:unverified:event-no-id');
  assert.equal(insert.args[2], null);
});

test('zachowuje historyczne źródło gift i akceptuje myślnik w nicku', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zapiszSubskrypcje({
    broadcasterId: '12345',
    kickUserId: '34567',
    kickUsername: 'Nick-Z-Myslnikiem',
    expiresAtMs: Date.now() + 60_000,
    source: 'gift',
  });
  assert.equal(db.wywolania[0].typ, 'batch');
  assert.equal(db.wywolania[0].polecenia.length, 2);
  assert.match(db.wywolania[0].polecenia[0].sql, /UPDATE subscriptions SET kick_user_id/);
  assert.match(db.wywolania[0].polecenia[0].sql, /FROM account_links/);
  assert.match(db.wywolania[0].polecenia[0].sql, /COUNT\(DISTINCT kick_user_id\)/);
  assert.equal(db.wywolania[0].polecenia[1].args[5], 'gift');
  assert.equal(db.wywolania[0].polecenia[1].args[3], 'Nick-Z-Myslnikiem');
});

test('webhook nie przypisuje historycznej subskrypcji po samym nicku', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zakonczWebhook({
    broadcasterId: '12345',
    eventId: 'event-history-link',
    leaseToken: '123e4567-e89b-12d3-a456-426614174000',
    subscriptions: [{
      kickUserId: '34567',
      kickUsername: 'ReusedNick',
      expiresAtMs: Date.now() + 60_000,
      source: 'channel.subscription.new',
    }],
  });
  const batch = db.wywolania.find((call) => call.typ === 'batch');
  assert.ok(batch);
  const reconciliation = batch.polecenia.find((statement) => statement.sql.includes('UPDATE subscriptions SET kick_user_id'));
  assert.ok(reconciliation);
  assert.match(reconciliation.sql, /FROM account_links/);
  assert.match(reconciliation.sql, /kick_user_id = \?/);
  assert.match(reconciliation.sql, /COUNT\(DISTINCT kick_user_id\)/);
  assert.match(reconciliation.sql, /FROM webhook_events/);
});

test('retencja usuwa stare webhooki niezależnie od statusu', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  const usuniete = await repo.oczyscWebhooki({ retentionBeforeMs: Date.now() - 30 * 24 * 60 * 60 * 1000 });
  assert.equal(usuniete, 1);
  assert.equal(db.wywolania[0].typ, 'batch');
  assert.match(db.wywolania[0].polecenia[0].sql, /DELETE FROM webhook_events/);
  assert.ok(db.wywolania[0].polecenia[0].sql.includes("COALESCE(processed_at_ms, received_at_ms)"));
});

test('retencja odrzuca nieprawidłową granicę czasu', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(repo.oczyscWebhooki({ retentionBeforeMs: -1 }), /granica retencji/);
  assert.equal(db.wywolania.length, 0);
});

test('odrzuca zapytanie o subskrypcję bez nicku i ID', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(
    repo.sprawdzSubskrypcje({ broadcasterId: '12345' }),
    /Podaj ID lub nick/,
  );
  assert.equal(db.wywolania.length, 0);
});


test('zdarzenie z równym terminem wygaśnięcia nie nadpisuje metadanych subskrypcji', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zapiszSubskrypcje({
    broadcasterId: '12345',
    kickUserId: '34567',
    kickUsername: 'Nick',
    expiresAtMs: Date.now() + 60_000,
    source: 'channel.subscription.renewal',
  });
  const batch = db.wywolania[0];
  assert.equal(batch.typ, 'batch');
  const sql = batch.polecenia[1].sql;
  assert.match(batch.polecenia[0].sql, /UPDATE subscriptions SET kick_user_id/);
  assert.match(batch.polecenia[0].sql, /FROM account_links/);
  assert.match(batch.polecenia[0].sql, /COUNT\(DISTINCT kick_user_id\)/);
  assert.match(sql, /WHEN excluded\.expires_at_ms > subscriptions\.expires_at_ms/);
  assert.match(sql, /ELSE subscriptions\.source/);
  assert.match(sql, /ELSE subscriptions\.kick_username/);
});


test('blokada migracji używa zegara D1 i ma wygasający lease', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  const token = 'abcdefghijklmnopqrstuvwx123456';
  assert.equal(await repo.przejmijMigracje({
    broadcasterId: '12345', leaseToken: token, teraz: 1_000_000, leaseMs: 60_000,
  }), true);
  const sql = db.wywolania[0].sql;
  assert.match(sql, /ON CONFLICT\(broadcaster_id\) DO UPDATE/);
  assert.match(sql, /lease_expires_at_ms <= CAST\(\(julianday\('now'\)/);
  assert.match(sql, /status != 'completed'/);
  assert.deepEqual(db.wywolania[0].args, [
    '12345', token, 60_000, 1_000_000, 1_000_000, token,
  ]);
});


test('checkpoint odnawia lease zegarem D1 i zapisuje kursor oraz liczniki', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  const token = 'abcdefghijklmnopqrstuvwx123456';
  assert.equal(await repo.zapiszPostepMigracji({
    broadcasterId: '12345', leaseToken: token, phase: 'subscriptions',
    cursor: 'kv-cursor-1', counts: { links_imported: 12 }, teraz: 2_000_000,
  }), true);
  assert.match(db.wywolania[0].sql, /lease_token = \?/);
  assert.match(db.wywolania[0].sql, /lease_expires_at_ms > CAST\(\(julianday\('now'\)/);
  assert.deepEqual(db.wywolania[0].args, [
    'subscriptions', 'kv-cursor-1', '{"links_imported":12}',
    60_000, '12345', token,
  ]);
});


test('migracja nie może zostać zakończona po wygaśnięciu lease według zegara D1', async () => {
  const db = utworzFakeD1({ zmiany: 0 });
  const repo = utworzRepozytoriumD1(db);
  assert.equal(await repo.zakonczMigracje({
    broadcasterId: '12345', leaseToken: 'abcdefghijklmnopqrstuvwx123456', teraz: 3_000_000,
  }), false);
  assert.match(db.wywolania[0].sql, /status = 'running'/);
  assert.match(db.wywolania[0].sql, /lease_expires_at_ms > CAST\(\(julianday\('now'\)/);
  assert.deepEqual(db.wywolania[0].args, ['12345', 'abcdefghijklmnopqrstuvwx123456']);
});


test('checkpoint odrzuca niepoprawny etap i kursor przed SQL', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(repo.zapiszPostepMigracji({
    broadcasterId: '12345', leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    phase: 'unknown', counts: {},
  }), /etap migracji/);
  await assert.rejects(repo.zapiszPostepMigracji({
    broadcasterId: '12345', leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    phase: 'links', cursor: 'x'.repeat(2049), counts: {},
  }), /kursor migracji/);
  assert.equal(db.wywolania.length, 0);
});


test('import powiązania z KV zachowuje linked_at i rozróżnia konflikt od utraty lease', async () => {
  const db = utworzFakeD1({ pierwszy: { imported: 1 } });
  const repo = utworzRepozytoriumD1(db);
  const nowy = await repo.importujPowiazanieMigracja({
    broadcasterId: '12345', sourceKey: 'link:discord:23456789012345678',
    discordUserId: '23456789012345678', kickUserId: '34567', kickUsername: 'Nick',
    linkedAtMs: 900_000,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456',
  });
  assert.equal(nowy, true);
  const batch = db.wywolania[0];
  assert.equal(batch.typ, 'batch');
  assert.equal(batch.polecenia.length, 4);
  assert.match(batch.polecenia[0].sql, /INSERT INTO account_links/);
  assert.match(batch.polecenia[0].sql, /FROM migration_runs/);
  assert.match(batch.polecenia[0].sql, /lease_token = \?/);
  assert.match(batch.polecenia[0].sql, /lease_expires_at_ms >/);
  assert.match(batch.polecenia[0].sql, /ON CONFLICT DO NOTHING/);
  assert.equal(batch.polecenia[0].args[4], 900_000);
  assert.match(batch.polecenia[1].sql, /UPDATE account_links SET kick_user_id/);
  assert.match(batch.polecenia[1].sql, /NOT EXISTS/);
  assert.match(batch.polecenia[1].sql, /other.kick_user_id/);
  assert.match(batch.polecenia[2].sql, /INSERT OR IGNORE INTO migration_items/);
  assert.match(batch.polecenia[2].sql, /WHERE EXISTS/);
  assert.match(batch.polecenia[2].sql, /FROM migration_runs/);
  assert.match(batch.polecenia[3].sql, /COALESCE\(/);
  assert.match(batch.polecenia[3].sql, /JOIN account_links/);
  assert.match(batch.polecenia[3].sql, /ELSE -1 END AS imported/);
  assert.equal(db.wywolania.length, 1, 'Odczyt markera musi być częścią tego samego batcha.');
  assert.doesNotMatch(batch.polecenia.map(x => x.sql).join(' '), /audit_log/);

  const conflictDb = utworzFakeD1({ pierwszy: { imported: 0 } });
  const conflictRepo = utworzRepozytoriumD1(conflictDb);
  assert.equal(await conflictRepo.importujPowiazanieMigracja({
    broadcasterId: '12345', sourceKey: 'link:discord:23456789012345678',
    discordUserId: '23456789012345678', kickUserId: '34567', kickUsername: 'Nick',
    leaseToken: 'abcdefghijklmnopqrstuvwx123456',
  }), false, 'Konflikt unikalności nie może być zgłaszany jako utrata lease.');
});


test('import subskrypcji z KV zapisuje rekord przed markerem i weryfikuje oba', async () => {
  const db = utworzFakeD1({ pierwszy: { imported: 1 } });
  const repo = utworzRepozytoriumD1(db);
  const nowa = await repo.importujSubskrypcjeMigracja({
    broadcasterId: '12345', sourceKey: 'sub:testuser',
    kickUserId: '34567', kickUsername: 'TestUser',
    expiresAtMs: Date.now() + 60_000, source: 'admin',
    leaseToken: 'abcdefghijklmnopqrstuvwx123456',
  });
  assert.equal(nowa, true);
  const batch = db.wywolania[0];
  assert.equal(batch.typ, 'batch');
  assert.equal(batch.polecenia.length, 4);
  assert.match(batch.polecenia[0].sql, /INSERT INTO subscriptions/);
  assert.match(batch.polecenia[0].sql, /lease_token = \?/);
  assert.match(batch.polecenia[0].sql, /lease_expires_at_ms >/);
  assert.match(batch.polecenia[0].sql, /ON CONFLICT\(broadcaster_id, subscriber_key\) DO UPDATE/);
  assert.match(batch.polecenia[1].sql, /INSERT OR IGNORE INTO migration_items/);
  assert.match(batch.polecenia[1].sql, /FROM subscriptions/);
  assert.match(batch.polecenia[1].sql, /FROM migration_runs/);
  assert.match(batch.polecenia[2].sql, /__lease_lost__/);
  assert.match(batch.polecenia[2].sql, /NOT EXISTS/);
  assert.match(batch.polecenia[3].sql, /JOIN subscriptions AS sub/);
  assert.match(batch.polecenia[3].sql, /ELSE -1 END AS imported/);
  assert.equal(db.wywolania.length, 1, 'Odczyt markera musi być częścią tego samego batcha.');
});


test('import migracyjny normalizuje legacy source do wartości zgodnych z CHECK D1', async () => {
  const aliases = [
    ['gift', 'channel.subscription.gifts'],
    ['new', 'channel.subscription.new'],
    ['renewal', 'channel.subscription.renewal'],
  ];

  for (const [source, expected] of aliases) {
    const db = utworzFakeD1({ pierwszy: { imported: 1 } });
    const repo = utworzRepozytoriumD1(db);
    await repo.importujSubskrypcjeMigracja({
      broadcasterId: '12345',
      sourceKey: 'sub:testuser',
      kickUserId: '34567',
      kickUsername: 'TestUser',
      expiresAtMs: Date.now() + 60_000,
      source,
      leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    });
    assert.equal(db.wywolania[0].polecenia[0].args[7], expected, `source ${source}`);
  }
});

test('brakujące i nieznane legacy source pozostaje jawnie legacy_unknown', async () => {
  for (const source of [undefined, null, '', 'unexpected-source']) {
    const db = utworzFakeD1({ pierwszy: { imported: 1 } });
    const repo = utworzRepozytoriumD1(db);
    await repo.importujSubskrypcjeMigracja({
      broadcasterId: '12345',
      sourceKey: 'sub:testuser',
      kickUserId: '34567',
      kickUsername: 'TestUser',
      expiresAtMs: Date.now() + 60_000,
      source,
      leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    });
    assert.equal(db.wywolania[0].polecenia[0].args[7], 'legacy_unknown');
    assert.match(db.wywolania[0].polecenia[0].sql, /subscriptions\.source = 'legacy_unknown'[\s\S]*excluded\.source <> 'legacy_unknown'/);
  }
});

test('import migracyjny odrzuca klucz spoza właściwego prefiksu przed SQL', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(repo.importujPowiazanieMigracja({
    broadcasterId: '12345', sourceKey: 'sub:wrong',
    discordUserId: '23456789012345678', kickUserId: '34567', kickUsername: 'Nick',
  }), /klucz źródłowy/);
  await assert.rejects(repo.importujSubskrypcjeMigracja({
    broadcasterId: '12345', sourceKey: 'link:wrong',
    kickUserId: '34567', kickUsername: 'Nick',
    expiresAtMs: Date.now() + 60_000, source: 'admin',
  }), /klucz źródłowy/);
  assert.equal(db.wywolania.length, 0);
});



test('import migracyjny wymaga lease przed wykonaniem SQL', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(repo.importujPowiazanieMigracja({
    broadcasterId: '12345', sourceKey: 'link:discord:23456789012345678',
    discordUserId: '23456789012345678', kickUserId: '34567', kickUsername: 'Nick',
  }), /token blokady migracji/);
  await assert.rejects(repo.importujSubskrypcjeMigracja({
    broadcasterId: '12345', sourceKey: 'sub:testuser',
    kickUserId: '34567', kickUsername: 'TestUser',
    expiresAtMs: Date.now() + 60_000, source: 'admin',
  }), /token blokady migracji/);
  assert.equal(db.wywolania.length, 0);
});

test('utrata lease w trakcie importu przerywa zapis i zgłasza konflikt właściciela', async () => {
  const token = 'abcdefghijklmnopqrstuvwx123456';
  const db = utworzFakeD1({ pierwszy: { imported: -1 } });
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(repo.importujPowiazanieMigracja({
    broadcasterId: '12345', sourceKey: 'link:discord:23456789012345678',
    discordUserId: '23456789012345678', kickUserId: '34567', kickUsername: 'Nick',
    leaseToken: token,
  }), /Utracono lease migracji/);
  await assert.rejects(repo.importujSubskrypcjeMigracja({
    broadcasterId: '12345', sourceKey: 'sub:testuser',
    kickUserId: '34567', kickUsername: 'TestUser',
    expiresAtMs: Date.now() + 60_000, source: 'admin', leaseToken: token,
  }), /Utracono lease migracji/);
  assert.equal(db.wywolania.length, 2);
  for (const call of db.wywolania) {
    assert.equal(call.typ, 'batch');
    assert.match(call.polecenia[0].sql, /FROM migration_runs/);
    assert.match(call.polecenia.at(-1).sql, /ELSE -1 END AS imported/);
  }
});

test('liczniki migracji są pobierane z trwałych markerów D1', async () => {
  const db = utworzFakeD1({ pierwszy: { links: 3, subscriptions: 7, total: 10 } });
  const repo = utworzRepozytoriumD1(db);
  assert.deepEqual(await repo.policzElementyMigracji({ broadcasterId: '12345' }), {
    links: 3, subscriptions: 7, total: 10,
  });
  assert.equal(db.wywolania[0].typ, 'first');
  assert.match(db.wywolania[0].sql, /FROM migration_items/);
  assert.deepEqual(db.wywolania[0].args, ['12345']);
});


test('równoległe żądania nie mogą jednocześnie przejąć lease tego samego kanału', async () => {
  let stan = null;
  let kolejka = Promise.resolve();
  const dbNow = 1_000_000;
  const db = {
    prepare() {
      return { bind(...args) { return { async run() {
        let zwolnij;
        const poprzedni = kolejka;
        kolejka = new Promise((resolve) => { zwolnij = resolve; });
        await poprzedni;
        try {
          const [kanal, token, leaseMs, started, updated, tokenPowtorzony] = args;
          const expiry = dbNow + leaseMs;
          if (!stan) {
            stan = { broadcaster_id: kanal, status: 'running', lease_token: token, lease_expires_at_ms: expiry, started_at_ms: started, updated_at_ms: updated };
            return { success: true, meta: { changes: 1 } };
          }
          if (stan.status !== 'completed' && (
            stan.lease_expires_at_ms == null
            || stan.lease_expires_at_ms <= dbNow
            || stan.lease_token === tokenPowtorzony
          )) {
            stan.lease_token = token;
            stan.lease_expires_at_ms = expiry;
            stan.updated_at_ms = updated;
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        } finally {
          zwolnij();
        }
      } }; } };
    },
    async batch() { throw new Error('Nieoczekiwany batch'); },
  };
  const repo = utworzRepozytoriumD1(db);
  const [pierwszy, drugi] = await Promise.all([
    repo.przejmijMigracje({ broadcasterId: '12345', leaseToken: 'token-pierwszy-abcdefghijkl', teraz: 1_000_000, leaseMs: 60_000 }),
    repo.przejmijMigracje({ broadcasterId: '12345', leaseToken: 'token-drugi-abcdefghijkl', teraz: 1_000_000, leaseMs: 60_000 }),
  ]);
  assert.deepEqual([pierwszy, drugi].sort(), [false, true]);
  assert.ok(['token-pierwszy-abcdefghijkl', 'token-drugi-abcdefghijkl'].includes(stan.lease_token));
});


test('wygasły lease może zostać odzyskany, ale aktywny lease pozostaje chroniony', async () => {
  let stan = null;
  let fakeNow = 1_000_000;
  const db = {
    prepare() {
      return { bind(...args) { return { async run() {
        const [kanal, token, leaseMs, started, updated, tokenPowtorzony] = args;
        const expiry = fakeNow + leaseMs;
        if (!stan) {
          stan = { broadcaster_id: kanal, status: 'running', lease_token: token, lease_expires_at_ms: expiry, started_at_ms: started, updated_at_ms: updated };
          return { success: true, meta: { changes: 1 } };
        }
        if (stan.status !== 'completed' && (
          stan.lease_expires_at_ms == null || stan.lease_expires_at_ms <= fakeNow || stan.lease_token === tokenPowtorzony
        )) {
          stan.lease_token = token; stan.lease_expires_at_ms = expiry;
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      } }; } };
    },
    async batch() { throw new Error('Nieoczekiwany batch'); },
  };
  const repo = utworzRepozytoriumD1(db);
  assert.equal(await repo.przejmijMigracje({ broadcasterId: '12345', leaseToken: 'token-pierwszy-abcdefghijkl', teraz: 1_000_000, leaseMs: 10_000 }), true);
  fakeNow = 1_005_000;
  assert.equal(await repo.przejmijMigracje({ broadcasterId: '12345', leaseToken: 'token-drugi-abcdefghijkl', teraz: 1_005_000, leaseMs: 10_000 }), false);
  fakeNow = 1_011_000;
  assert.equal(await repo.przejmijMigracje({ broadcasterId: '12345', leaseToken: 'token-drugi-abcdefghijkl', teraz: 1_011_000, leaseMs: 10_000 }), true);
  assert.equal(stan.lease_token, 'token-drugi-abcdefghijkl');
});


test('kanał jest przygotowywany i lease przejmowany atomowo według zegara D1', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  assert.equal(await repo.zapewnijKanalIPrzejmijMigracje({
    broadcasterId: '12345',
    username: 'TestChannel',
    leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    teraz: 1_000_000,
    leaseMs: 60_000,
  }), true);
  const batch = db.wywolania.find((x) => x.typ === 'batch');
  assert.ok(batch);
  assert.equal(batch.polecenia.length, 2);
  assert.match(batch.polecenia[0].sql, /INSERT INTO channels/);
  assert.match(batch.polecenia[0].sql, /NOT EXISTS/);
  assert.match(batch.polecenia[0].sql, /lease_expires_at_ms > CAST\(\(julianday\('now'\)/);
  assert.match(batch.polecenia[1].sql, /INSERT INTO migration_runs/);
  assert.match(batch.polecenia[1].sql, /lease_token = \?/);
  assert.deepEqual(batch.polecenia[1].args, ['12345', 'abcdefghijklmnopqrstuvwx123456', 60_000, 1_000_000, 1_000_000, 'abcdefghijklmnopqrstuvwx123456']);
});


test('atomowe przejecie migracji odrzuca nieprawidłowy nick i nie wykonuje SQL', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(repo.zapewnijKanalIPrzejmijMigracje({
    broadcasterId: '12345',
    username: 'zly nick',
    leaseToken: 'abcdefghijklmnopqrstuvwx123456',
  }), /nick Kick/);
  assert.equal(db.wywolania.length, 0);
});

test('webhook nie cofa nicku ani źródła po starszym evencie', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.zakonczWebhook({
    broadcasterId: '12345',
    eventId: 'event-metadata-1',
    leaseToken: '123e4567-e89b-12d3-a456-426614174000',
    subscriptions: [{
      kickUserId: '34567',
      kickUsername: 'OldName',
      expiresAtMs: Date.now() + 60_000,
      source: 'channel.subscription.renewal',
    }],
  });
  const batch = db.wywolania.find((x) => x.typ === 'batch');
  assert.equal(batch.polecenia.length, 3);
  assert.match(batch.polecenia[0].sql, /UPDATE webhook_events[\s\S]*SET lease_expires_at_ms/);
  assert.match(batch.polecenia[1].sql, /UPDATE subscriptions SET kick_user_id/);
  assert.match(batch.polecenia[1].sql, /status = 'processing'/);
  assert.match(batch.polecenia[1].sql, /lease_token = \?/);
  const sql = batch.polecenia[2].sql;
  assert.match(sql, /WHEN excluded\.expires_at_ms > subscriptions\.expires_at_ms/);
  assert.match(sql, /THEN excluded\.kick_username ELSE subscriptions\.kick_username/);
  assert.match(sql, /THEN excluded\.source ELSE subscriptions\.source/);
});

test('zweryfikowane powiązanie uzupełnia ID tylko przy dokładnym zgodnym linku', async () => {
  const db = utworzFakeD1();
  const repo = utworzRepozytoriumD1(db);
  await repo.uzupelnijIdSubskrypcjiPoNicku({
    broadcasterId: '12345',
    kickUserId: '34567',
    kickUsername: 'OldName',
  });
  const call = db.wywolania.find((x) => x.typ === 'run');
  assert.match(call.sql, /UPDATE subscriptions/);
  assert.match(call.sql, /kick_user_id IS NULL/);
  assert.match(call.sql, /EXISTS \(\s*SELECT 1 FROM account_links/);
  assert.match(call.sql, /COUNT\(DISTINCT kick_user_id\)/);
  assert.deepEqual(call.args, ['34567', '12345', 'OldName', '12345', '34567', 'OldName', '12345', 'OldName']);
});


test('atomowe przygotowanie migracji propaguje awarię D1 batch po poprawnym przygotowaniu statements', async () => {
  let prepareCalls = 0;
  let batchCalls = 0;
  const db = {
    prepare(sql) {
      prepareCalls++;
      return {
        sql,
        bind(...args) { return { sql, args }; },
      };
    },
    async batch(statements) {
      batchCalls++;
      assert.equal(statements.length, 2);
      assert.ok(statements.every((statement) => typeof statement.sql === 'string' && Array.isArray(statement.args)));
      throw new Error('D1 batch unavailable');
    },
  };
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(repo.zapewnijKanalIPrzejmijMigracje({
    broadcasterId: '12345',
    username: 'TestChannel',
    leaseToken: 'abcdefghijklmnopqrstuvwx123456',
    teraz: 1_000_000,
    leaseMs: 60_000,
  }), /D1 batch unavailable/);
  assert.equal(prepareCalls, 2);
  assert.equal(batchCalls, 1);
});

test('heartbeat lease jest ograniczony do kanału, generacji, tokena i aktywnego terminu', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  const renewed = await repo.odnowLeaseZadaniaRoli({
    broadcasterId: '12345', id: 12, generation: 4,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456', leaseMs: 60_000, teraz: 9000,
  });
  assert.equal(renewed, true);
  assert.match(db.wywolania[0].sql, /broadcaster_id = \?/);
  assert.match(db.wywolania[0].sql, /operation_generation = \?/);
  assert.match(db.wywolania[0].sql, /lease_token = \?/);
  assert.match(db.wywolania[0].sql, /lease_expires_at_ms > \?/);
  assert.match(db.wywolania[0].sql, /status IN/);
  assert.deepEqual(db.wywolania[0].args, [
    69000, 9000, '12345', 12, 4, 'abcdefghijklmnopqrstuvwx123456', 9000,
  ]);
});

test('heartbeat odrzuca utracony lease i waliduje zakres odnowienia przed SQL', async () => {
  const db = utworzFakeD1({ zmiany: 0 });
  const repo = utworzRepozytoriumD1(db);
  assert.equal(await repo.odnowLeaseZadaniaRoli({
    broadcasterId: '12345', id: 12, generation: 4,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456', teraz: 9000,
  }), false);
  await assert.rejects(repo.odnowLeaseZadaniaRoli({
    broadcasterId: '12345', id: 12, generation: 4,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456', leaseMs: 121_000, teraz: 9000,
  }), /Nieprawidłowe dane odnowienia lease/);
  assert.equal(db.wywolania.length, 1);
});

test('wynik zadania roli jest ograniczony do kanału i wymaga ID kanału', async () => {
  const db = utworzFakeD1({ zmiany: 1 });
  const repo = utworzRepozytoriumD1(db);
  await assert.rejects(() => repo.zakonczZadanieRoli({
    id: 12, generation: 4, leaseToken: 'abcdefghijklmnopqrstuvwx123456', status: 'revoked', teraz: 9000,
  }), TypeError);
  assert.equal(db.wywolania.length, 0);
  await repo.zakonczZadanieRoli({
    broadcasterId: '123456789', id: 12, generation: 4,
    leaseToken: 'abcdefghijklmnopqrstuvwx123456', status: 'revoked', teraz: 9000,
  });
  const [audyt, aktualizacja] = db.wywolania[0].polecenia;
  for (const polecenie of [audyt, aktualizacja]) {
    assert.match(polecenie.sql, /broadcaster_id = \? AND id = \? AND operation_generation = \?/);
    assert.ok(polecenie.args.includes('123456789'));
  }
});
