import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { utworzRepozytoriumD1 } from '../d1-repository.js';

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const apiToken = process.env.CLOUDFLARE_API_TOKEN || '';
const databaseId = process.env.D1_TEST_DATABASE_ID || '';
const productionDatabaseId = '8130d703-3197-41c4-b480-5dabdbf062a7';
const skonfigurowano = Boolean(accountId && apiToken && databaseId);
const expectedAccountId = '1bf7a2788e0a1d36e5aebc15ecf56f9f';
const expectedTestDatabaseId = '232c709f-b295-4b36-956a-dcbe4efd2029';

if (skonfigurowano && (accountId !== expectedAccountId || databaseId !== expectedTestDatabaseId)) {
  throw new Error('Testy integracyjne mogą działać wyłącznie na zatwierdzonej, dedykowanej bazie kick-sub-checker-test.');
}

if (databaseId === productionDatabaseId) {
  throw new Error('Testy integracyjne odmawiają pracy na produkcyjnej bazie D1.');
}

async function zapytaj(sql, params = []) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params: params.map(String) }),
      signal: AbortSignal.timeout(15_000),
    },
  );

  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true) {
    const opis = body?.errors?.map((blad) => blad.message).join('; ')
      || `HTTP ${response.status}`;
    throw new Error(`Cloudflare D1: ${opis}`);
  }

  return body.result?.[0] || { results: [], meta: {} };
}

async function batchuj(polecenia) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        batch: polecenia.map(({ sql, params = [] }) => ({ sql, params: params.map(String) })),
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );

  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true) {
    const opis = body?.errors?.map((blad) => blad.message).join('; ')
      || `HTTP ${response.status}`;
    throw new Error(`Cloudflare D1 batch: ${opis}`);
  }
  return body.result || [];
}

async function sprawdzBazeTestowa() {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}`,
    {
      headers: { Authorization: `Bearer ${apiToken}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true) {
    throw new Error('Nie można zweryfikować docelowej bazy D1.');
  }
  assert.equal(
    body.result?.name,
    'kick-sub-checker-test',
    'Testy mogą działać wyłącznie na bazie kick-sub-checker-test.',
  );
}

async function zapewnijMigracjeRoleGrants() {
  const migration = await readFile(new URL('../migrations/0009_role_grants.sql', import.meta.url), 'utf8');
  const statements = migration.split(';').map((sql) => sql.trim()).filter(Boolean);
  await batchuj(statements.map((sql) => ({ sql, params: [] })));
  const kolumny = await zapytaj('PRAGMA table_info(role_grants)');
  const nazwy = new Set((kolumny.results || []).map((wiersz) => wiersz.name));
  for (const nazwa of [
    'broadcaster_id', 'guild_id', 'discord_user_id', 'kick_user_id', 'role_id',
    'status', 'desired_state', 'operation_generation', 'attempt_count',
    'next_retry_at_ms', 'last_error', 'created_at_ms', 'updated_at_ms',
    'granted_at_ms', 'revoked_at_ms', 'lease_token', 'lease_expires_at_ms',
  ]) assert.ok(nazwy.has(nazwa), `Migracja 0009 nie utworzyła kolumny ${nazwa}.`);
  const indeks = await zapytaj(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_role_grants_due', 'idx_role_grants_member', 'idx_role_grants_kick_identity', 'idx_role_grants_lease')",
  );
  assert.equal(indeks.results?.length, 4, 'Migracja 0009 musi utworzyć cztery indeksy kolejki i reconcile.');
}

async function zapewnijMigracjeWebhookLease() {
  const kolumny = await zapytaj('PRAGMA table_info(webhook_events)');
  const nazwy = new Set((kolumny.results || []).map((wiersz) => wiersz.name));
  if (!nazwy.has('lease_token')) {
    await zapytaj('ALTER TABLE webhook_events ADD COLUMN lease_token TEXT');
  }
  if (!nazwy.has('lease_expires_at_ms')) {
    await zapytaj('ALTER TABLE webhook_events ADD COLUMN lease_expires_at_ms INTEGER');
  }
  const poMigracji = await zapytaj('PRAGMA table_info(webhook_events)');
  const aktualne = new Set((poMigracji.results || []).map((wiersz) => wiersz.name));
  assert.ok(aktualne.has('lease_token'));
  assert.ok(aktualne.has('lease_expires_at_ms'));
}

function noweId() {
  return (BigInt(Date.now()) * 1_000_000n
    + BigInt(Math.floor(Math.random() * 1_000_000))).toString();
}

test('rzeczywisty D1: ograniczenia, źródła, deduplikacja, CASCADE i role_grants RESTRICT', {
  skip: !skonfigurowano && 'Ustaw CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN i D1_TEST_DATABASE_ID.',
}, async () => {
  await sprawdzBazeTestowa();
  // Migracja jest stosowana wyłącznie do zweryfikowanej bazy testowej.
  await zapewnijMigracjeWebhookLease();
  await zapewnijMigracjeRoleGrants();

  const indeksId = await zapytaj(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    ['idx_subscriptions_broadcaster_user_expiry'],
  );
  assert.equal(indeksId.results?.length, 1, 'Migracja 0006 musi utworzyć indeks wyszukiwania subskrypcji po Kick User ID.');
  assert.match(
    indeksId.results[0].sql,
    /ON subscriptions\s*\(broadcaster_id,\s*kick_user_id,\s*expires_at_ms DESC\)\s*WHERE kick_user_id IS NOT NULL/i,
  );

  const broadcasterId = noweId();
  const discordId = noweId();
  const kickId = noweId();
  const teraz = Date.now();

  try {
    await zapytaj(
      'INSERT INTO channels (broadcaster_id, broadcaster_username, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)',
      [broadcasterId, 'd1-integration-test', teraz, teraz],
    );

    await assert.rejects(
      zapytaj(
        "INSERT INTO channels (broadcaster_id, broadcaster_username, created_at_ms, updated_at_ms) VALUES (NULL, 'null-test', 1, 1)",
      ),
      /broadcaster_id is required/i,
    );

    await assert.rejects(
      zapytaj('UPDATE channels SET broadcaster_id = NULL WHERE broadcaster_id = ?', [broadcasterId]),
      /broadcaster_id is required/i,
    );

    const zrodla = [
      'channel.subscription.new',
      'channel.subscription.renewal',
      'channel.subscription.gifts',
      'gift',
      'new',
      'renewal',
      'admin',
    ];

    for (let i = 0; i < zrodla.length; i++) {
      await zapytaj(
        'INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [broadcasterId, `id:${kickId}${i}`, `${kickId}${i}`, `subscriber-${i}`, teraz + 60_000, zrodla[i], teraz],
      );
    }

    await assert.rejects(
      zapytaj(
        'INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_username, expires_at_ms, source, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        [broadcasterId, 'invalid-source', 'invalid-source', teraz + 60_000, 'invalid', teraz],
      ),
      /CHECK constraint failed/i,
    );

    const link = await zapytaj(
      'INSERT INTO account_links (broadcaster_id, discord_user_id, kick_user_id, kick_username, linked_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [broadcasterId, discordId, kickId, 'integration-user', teraz, teraz],
    );
    assert.equal(link.meta?.changes, 1);

    await assert.rejects(
      zapytaj(
        'INSERT INTO account_links (broadcaster_id, discord_user_id, kick_user_id, kick_username, linked_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        [broadcasterId, `${discordId}1`, kickId, 'duplicate-user', teraz, teraz],
      ),
      /UNIQUE constraint failed/i,
    );

    const event = await zapytaj(
      "INSERT OR IGNORE INTO webhook_events (broadcaster_id, event_id, event_type, status, received_at_ms) VALUES (?, ?, ?, 'processing', ?)",
      [broadcasterId, 'integration-event', 'channel.subscription.new', teraz],
    );
    const duplicate = await zapytaj(
      "INSERT OR IGNORE INTO webhook_events (broadcaster_id, event_id, event_type, status, received_at_ms) VALUES (?, ?, ?, 'processing', ?)",
      [broadcasterId, 'integration-event', 'channel.subscription.new', teraz + 1],
    );
    assert.equal(event.meta?.changes, 1);
    assert.equal(duplicate.meta?.changes, 0);

    // Testujemy rzeczywistą metodę repozytorium na testowej D1, a nie tylko SQL fixture.
    const adapterD1 = {
      prepare(sql) {
        return {
          sql,
          bind(...params) {
            return {
              sql, args: params,
              async run() { return zapytaj(sql, params); },
              async first() {
                const wynik = await zapytaj(sql, params);
                return wynik.results?.[0] || null;
              },
            };
          },
        };
      },
      async batch(polecenia) {
        return batchuj(polecenia.map((polecenie) => ({
          sql: polecenie.sql,
          params: polecenie.args || [],
        })));
      },
    };
    const repoD1 = utworzRepozytoriumD1(adapterD1);
    const staleUnlink = await repoD1.odlaczKonto({
      broadcasterId, discordUserId: discordId, expectedKickUserId: noweId(),
    });
    assert.equal(staleUnlink, false, 'Stary unlink nie może skasować nowszego powiązania Kick.');
    const stillLinked = await zapytaj(
      'SELECT kick_user_id FROM account_links WHERE broadcaster_id = ? AND discord_user_id = ?',
      [broadcasterId, discordId],
    );
    assert.equal(stillLinked.results?.[0]?.kick_user_id, kickId);

    // Relink A→B: old identity always receives durable revoke; new grant exists only for trusted active B.
    const relinkGuildId = noweId();
    const relinkRoleId = noweId();
    await zapytaj(
      'INSERT INTO guild_configs (broadcaster_id, guild_id, subscriber_role_id, configured_by_discord_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [broadcasterId, relinkGuildId, relinkRoleId, discordId, teraz, teraz],
    );
    for (const scenario of [
      { name: 'active', hasSubscription: true, expiresAt: teraz + 120_000, expectedGrant: true },
      { name: 'inactive', hasSubscription: true, expiresAt: teraz - 1, expectedGrant: false },
      { name: 'unknown', hasSubscription: false, expiresAt: null, expectedGrant: false },
    ]) {
      const relinkDiscordId = noweId();
      const oldKickId = noweId();
      const newKickId = noweId();
      const newKickName = `relink-${scenario.name}`;
      await zapytaj(
        'INSERT INTO account_links (broadcaster_id, discord_user_id, kick_user_id, kick_username, linked_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        [broadcasterId, relinkDiscordId, oldKickId, `old-${scenario.name}`, teraz, teraz],
      );
      if (scenario.hasSubscription) {
        await zapytaj(
          'INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [broadcasterId, `id:${newKickId}`, newKickId, newKickName, scenario.expiresAt, 'channel.subscription.new', teraz],
        );
      }
      await repoD1.polaczKonto({
        broadcasterId, discordUserId: relinkDiscordId, kickUserId: newKickId,
        kickUsername: newKickName,
      });
      const linkAfterRelink = await zapytaj(
        'SELECT kick_user_id FROM account_links WHERE broadcaster_id = ? AND discord_user_id = ?',
        [broadcasterId, relinkDiscordId],
      );
      assert.equal(linkAfterRelink.results?.[0]?.kick_user_id, newKickId, `Relink ${scenario.name}: nowe powiązanie musi zostać zapisane.`);
      const oldRevoke = await zapytaj(
        "SELECT status, desired_state FROM role_grants WHERE broadcaster_id = ? AND guild_id = ? AND discord_user_id = ? AND kick_user_id = ? AND role_id = ?",
        [broadcasterId, relinkGuildId, relinkDiscordId, oldKickId, relinkRoleId],
      );
      assert.equal(oldRevoke.results?.[0]?.status, 'pending_revoke', `Relink ${scenario.name}: stary grant A musi trafić do revoke.`);
      assert.equal(oldRevoke.results?.[0]?.desired_state, 'revoke');
      const newGrant = await zapytaj(
        "SELECT status, desired_state FROM role_grants WHERE broadcaster_id = ? AND guild_id = ? AND discord_user_id = ? AND kick_user_id = ? AND role_id = ?",
        [broadcasterId, relinkGuildId, relinkDiscordId, newKickId, relinkRoleId],
      );
      assert.equal(newGrant.results?.length === 1, scenario.expectedGrant,
        `Relink ${scenario.name}: nowy grant istnieje wyłącznie dla aktywnej subskrypcji B.`);
      if (scenario.expectedGrant) {
        assert.equal(newGrant.results[0].status, 'pending_grant');
        assert.equal(newGrant.results[0].desired_state, 'grant');
      }
    }

    const concurrentEventId = `concurrent-${crypto.randomUUID()}`;
    const rownolegle = await Promise.all([
      repoD1.przejmijWebhook({
        broadcasterId, eventId: concurrentEventId,
        eventType: 'channel.subscription.new',
      }),
      repoD1.przejmijWebhook({
        broadcasterId, eventId: concurrentEventId,
        eventType: 'channel.subscription.new',
      }),
    ]);
    assert.deepEqual(
      rownolegle.map((wynik) => wynik.status).sort(),
      ['acquired', 'processing'],
      'Dokładnie jedna równoległa dostawa może przejąć webhook; druga musi dostać retryable processing.',
    );
    const wlascicielWebhooka = rownolegle.find((wynik) => wynik.status === 'acquired');
    await repoD1.zakonczWebhook({
      broadcasterId, eventId: concurrentEventId,
      leaseToken: wlascicielWebhooka.leaseToken, subscriptions: [],
    });
    assert.deepEqual(
      await repoD1.przejmijWebhook({
        broadcasterId, eventId: concurrentEventId,
        eventType: 'channel.subscription.new',
      }),
      { status: 'processed' },
    );
    assert.deepEqual(
      await repoD1.przejmijWebhook({
        broadcasterId, eventId: concurrentEventId,
        eventType: 'channel.subscription.renewal',
      }),
      { status: 'conflict' },
    );

    // Dwa różne eventy dla jednego stabilnego Kick ID mogą dotrzeć równolegle
    // i poza kolejnością. Najdłuższy expiry i jego metadane muszą wygrać.
    const monotonicKickId = noweId();
    const newerEventId = `monotonic-newer-${crypto.randomUUID()}`;
    const olderEventId = `monotonic-older-${crypto.randomUUID()}`;
    const newerLease = await repoD1.przejmijWebhook({
      broadcasterId, eventId: newerEventId,
      eventType: 'channel.subscription.renewal',
    });
    const olderLease = await repoD1.przejmijWebhook({
      broadcasterId, eventId: olderEventId,
      eventType: 'channel.subscription.new',
    });
    assert.equal(newerLease.status, 'acquired');
    assert.equal(olderLease.status, 'acquired');
    const newerExpiry = teraz + 240_000;
    const olderExpiry = teraz + 120_000;
    await Promise.all([
      repoD1.zakonczWebhook({
        broadcasterId, eventId: newerEventId, leaseToken: newerLease.leaseToken,
        subscriptions: [{
          kickUserId: monotonicKickId, kickUsername: 'newer-kick-name',
          expiresAtMs: newerExpiry, source: 'channel.subscription.renewal',
        }],
      }),
      repoD1.zakonczWebhook({
        broadcasterId, eventId: olderEventId, leaseToken: olderLease.leaseToken,
        subscriptions: [{
          kickUserId: monotonicKickId, kickUsername: 'older-kick-name',
          expiresAtMs: olderExpiry, source: 'channel.subscription.new',
        }],
      }),
    ]);
    const monotonicState = await zapytaj(
      'SELECT kick_username, expires_at_ms, source FROM subscriptions WHERE broadcaster_id = ? AND subscriber_key = ?',
      [broadcasterId, `id:${monotonicKickId}`],
    );
    assert.equal(monotonicState.results?.length, 1);
    assert.equal(monotonicState.results[0].kick_username, 'newer-kick-name');
    assert.equal(Number(monotonicState.results[0].expires_at_ms), newerExpiry);
    assert.equal(monotonicState.results[0].source, 'channel.subscription.renewal');

    // Identyczny expires_at nie pozwala starszemu webhookowi nadpisać metadanych.
    const equalKickId = noweId();
    const equalExpiry = Date.now() + 120_000;
    const equalFirstId = `equal-first-${crypto.randomUUID()}`;
    const equalSecondId = `equal-second-${crypto.randomUUID()}`;
    const equalFirstLease = await repoD1.przejmijWebhook({
      broadcasterId, eventId: equalFirstId, eventType: 'channel.subscription.renewal',
    });
    const equalSecondLease = await repoD1.przejmijWebhook({
      broadcasterId, eventId: equalSecondId, eventType: 'channel.subscription.new',
    });
    assert.equal(equalFirstLease.status, 'acquired');
    assert.equal(equalSecondLease.status, 'acquired');
    await repoD1.zakonczWebhook({
      broadcasterId, eventId: equalFirstId, leaseToken: equalFirstLease.leaseToken,
      subscriptions: [{
        kickUserId: equalKickId, kickUsername: 'equal-expiry-current',
        expiresAtMs: equalExpiry, source: 'channel.subscription.renewal',
      }],
    });
    await repoD1.zakonczWebhook({
      broadcasterId, eventId: equalSecondId, leaseToken: equalSecondLease.leaseToken,
      subscriptions: [{
        kickUserId: equalKickId, kickUsername: 'equal-expiry-stale',
        expiresAtMs: equalExpiry, source: 'channel.subscription.new',
      }],
    });
    const equalState = await zapytaj(
      'SELECT kick_username, expires_at_ms, source FROM subscriptions WHERE broadcaster_id = ? AND subscriber_key = ?',
      [broadcasterId, `id:${equalKickId}`],
    );
    assert.equal(equalState.results?.[0]?.kick_username, 'equal-expiry-current');
    assert.equal(Number(equalState.results?.[0]?.expires_at_ms), equalExpiry);
    assert.equal(equalState.results?.[0]?.source, 'channel.subscription.renewal');

    const retryEventId = `retry-${crypto.randomUUID()}`;
    const pierwszePrzejecie = await repoD1.przejmijWebhook({
      broadcasterId, eventId: retryEventId,
      eventType: 'channel.subscription.new',
    });
    assert.equal(pierwszePrzejecie.status, 'acquired');
    assert.equal(await repoD1.oznaczWebhookNieudany({
      broadcasterId, eventId: retryEventId,
      leaseToken: pierwszePrzejecie.leaseToken,
    }), true);
    const ponownePrzejecie = await repoD1.przejmijWebhook({
      broadcasterId, eventId: retryEventId,
      eventType: 'channel.subscription.new',
    });
    assert.equal(ponownePrzejecie.status, 'acquired');
    await repoD1.oznaczWebhookNieudany({
      broadcasterId, eventId: retryEventId,
      leaseToken: ponownePrzejecie.leaseToken,
    });

    const leaseEventId = 'integration-lease-event';
    await zapytaj(
      "INSERT INTO webhook_events (broadcaster_id, event_id, event_type, status, received_at_ms, lease_token, lease_expires_at_ms) VALUES (?, ?, ?, 'processing', ?, ?, ?)",
      [broadcasterId, leaseEventId, 'channel.subscription.new', teraz, 'old-lease-token', teraz - 1],
    );
    const przejecieLease = await zapytaj(
      `UPDATE webhook_events
       SET lease_token = ?, lease_expires_at_ms = ?
       WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
         AND lease_expires_at_ms <= ?`,
      ['new-lease-token', teraz + 300_000, broadcasterId, leaseEventId, teraz],
    );
    assert.equal(przejecieLease.meta?.changes, 1);
    const finalizacjaStarego = await zapytaj(
      `UPDATE webhook_events SET status = 'processed'
       WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
         AND lease_token = ? AND lease_expires_at_ms > ?`,
      [broadcasterId, leaseEventId, 'old-lease-token', teraz],
    );
    assert.equal(finalizacjaStarego.meta?.changes, 0, 'Stary właściciel lease nie może sfinalizować eventu.');
    const finalizacjaNowego = await zapytaj(
      `UPDATE webhook_events SET status = 'processed', lease_token = NULL, lease_expires_at_ms = NULL
       WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
         AND lease_token = ? AND lease_expires_at_ms > ?`,
      [broadcasterId, leaseEventId, 'new-lease-token', teraz],
    );
    assert.equal(finalizacjaNowego.meta?.changes, 1);

    await zapytaj(
      'INSERT INTO audit_log (broadcaster_id, actor_type, actor_id, action, metadata_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [broadcasterId, 'system', 'integration-test', 'integration.test', '{}', teraz],
    );

    // Starszy webhook z ID musi uzupełnić historyczny rekord po nicku,
    // nie może jednak obniżyć jego nowszej daty wygaśnięcia.
    const historyKickId = noweId();
    const historyExpiry = teraz + 120_000;
    await zapytaj(
      'INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms) VALUES (?, ?, NULL, ?, ?, ?, ?)',
      [broadcasterId, 'name:historic-user', 'historic-user', historyExpiry, 'channel.subscription.renewal', teraz],
    );
    await zapytaj(
      `UPDATE subscriptions SET kick_user_id = ?
        WHERE broadcaster_id = ? AND kick_username = ? COLLATE NOCASE
          AND kick_user_id IS NULL
          AND EXISTS (
            SELECT 1 FROM webhook_events
            WHERE broadcaster_id = ? AND event_id = ? AND status = 'processing'
          )`,
      [historyKickId, broadcasterId, 'historic-user', broadcasterId, 'integration-event'],
    );
    await zapytaj(
      'INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [broadcasterId, `id:${historyKickId}`, historyKickId, 'historic-user', teraz + 60_000, 'channel.subscription.new', teraz + 1],
    );
    const historyById = await zapytaj(
      'SELECT kick_username, expires_at_ms, source FROM subscriptions WHERE broadcaster_id = ? AND kick_user_id = ? ORDER BY expires_at_ms DESC LIMIT 1',
      [broadcasterId, historyKickId],
    );
    assert.equal(historyById.results?.[0]?.kick_username, 'historic-user');
    assert.equal(Number(historyById.results?.[0]?.expires_at_ms), historyExpiry);
    assert.equal(historyById.results?.[0]?.source, 'channel.subscription.renewal');

    const migrationLease = 'integration-migration-lease-token';
    await zapytaj(
      "INSERT INTO migration_runs (broadcaster_id, status, phase, counts_json, lease_token, lease_expires_at_ms, started_at_ms, updated_at_ms) VALUES (?, 'running', 'links', '{}', ?, ?, ?, ?)",
      [broadcasterId, migrationLease, teraz + 300_000, teraz, teraz],
    );

    const linkSourceKey = `link:discord:${discordId}`;
    const linkBatch = [
      {
        sql: `INSERT INTO account_links (broadcaster_id, discord_user_id, kick_user_id, kick_username, linked_at_ms, updated_at_ms)
          SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
            SELECT 1 FROM migration_runs WHERE broadcaster_id = ? AND status = 'running'
              AND lease_token = ? AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
          ) ON CONFLICT DO NOTHING`,
        params: [broadcasterId, discordId, kickId, 'integration-user', teraz, teraz, broadcasterId, migrationLease],
      },
      {
        sql: `INSERT OR IGNORE INTO migration_items (broadcaster_id, phase, source_key, imported_at_ms)
          SELECT ?, 'links', ?, ? WHERE EXISTS (
            SELECT 1 FROM account_links
            WHERE broadcaster_id = ? AND discord_user_id = ? AND kick_user_id = ?
          ) AND EXISTS (
            SELECT 1 FROM migration_runs WHERE broadcaster_id = ? AND status = 'running'
              AND lease_token = ? AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
          )`,
        params: [broadcasterId, linkSourceKey, teraz, broadcasterId, discordId, kickId, broadcasterId, migrationLease],
      },
      {
        sql: `SELECT CASE WHEN EXISTS (
          SELECT 1 FROM migration_runs WHERE broadcaster_id = ? AND status = 'running'
            AND lease_token = ? AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
        ) THEN (SELECT 1 FROM migration_items WHERE broadcaster_id = ? AND phase = 'links' AND source_key = ? LIMIT 1)
        ELSE -1 END AS imported`,
        params: [broadcasterId, migrationLease, broadcasterId, linkSourceKey],
      },
    ];
    const linkFirst = await batchuj(linkBatch);
    const linkRetry = await batchuj(linkBatch);
    assert.equal(linkFirst[2]?.results?.[0]?.imported, 1);
    assert.equal(linkRetry[2]?.results?.[0]?.imported, 1);

    const subSourceKey = 'sub:integration-user';
    const subBatch = (expiry, username, source, lease = migrationLease) => [
      {
        sql: `INSERT OR IGNORE INTO migration_items (broadcaster_id, phase, source_key, imported_at_ms)
          SELECT ?, 'subscriptions', ?, ? WHERE EXISTS (
            SELECT 1 FROM migration_runs WHERE broadcaster_id = ? AND status = 'running'
              AND lease_token = ? AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
          )`,
        params: [broadcasterId, subSourceKey, teraz, broadcasterId, lease],
      },
      {
        sql: `INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms)
          SELECT ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM migration_items WHERE broadcaster_id = ? AND phase = 'subscriptions' AND source_key = ?)
            AND EXISTS (SELECT 1 FROM migration_runs WHERE broadcaster_id = ? AND status = 'running'
              AND lease_token = ? AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
          ON CONFLICT(broadcaster_id, subscriber_key) DO UPDATE SET
            kick_user_id = CASE WHEN excluded.expires_at_ms >= subscriptions.expires_at_ms THEN COALESCE(excluded.kick_user_id, subscriptions.kick_user_id) ELSE subscriptions.kick_user_id END,
            kick_username = CASE WHEN excluded.expires_at_ms >= subscriptions.expires_at_ms THEN excluded.kick_username ELSE subscriptions.kick_username END,
            expires_at_ms = MAX(subscriptions.expires_at_ms, excluded.expires_at_ms),
            source = CASE WHEN excluded.expires_at_ms >= subscriptions.expires_at_ms THEN excluded.source ELSE subscriptions.source END,
            updated_at_ms = CASE WHEN excluded.expires_at_ms >= subscriptions.expires_at_ms THEN excluded.updated_at_ms ELSE subscriptions.updated_at_ms END`,
        params: [broadcasterId, `id:${kickId}`, kickId, username, expiry, source, teraz, broadcasterId, subSourceKey, broadcasterId, lease],
      },
      {
        sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM migration_runs WHERE broadcaster_id = ? AND status = 'running'
          AND lease_token = ? AND lease_expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
          THEN (SELECT 1 FROM migration_items WHERE broadcaster_id = ? AND phase = 'subscriptions' AND source_key = ? LIMIT 1)
          ELSE -1 END AS imported`,
        params: [broadcasterId, lease, broadcasterId, subSourceKey],
      },
    ];
    const expiryNowa = teraz + 120_000;
    const staryLease = await batchuj(subBatch(teraz + 180_000, 'stale-worker', 'new', 'stale-migration-lease-token'));
    assert.equal(staryLease[2]?.results?.[0]?.imported, -1, 'Stary lease nie może zapisać subskrypcji.');
    const subFirst = await batchuj(subBatch(expiryNowa, 'newer-user', 'renewal'));
    const subRetry = await batchuj(subBatch(teraz + 1, 'older-user', 'new'));
    assert.equal(subFirst[2]?.results?.[0]?.imported, 1);
    assert.equal(subRetry[2]?.results?.[0]?.imported, 1);
    const subState = await zapytaj(
      'SELECT kick_username, expires_at_ms, source FROM subscriptions WHERE broadcaster_id = ? AND subscriber_key = ?',
      [broadcasterId, `id:${kickId}`],
    );
    assert.equal(subState.results?.[0]?.kick_username, 'newer-user');
    assert.equal(Number(subState.results?.[0]?.expires_at_ms), expiryNowa);
    assert.equal(subState.results?.[0]?.source, 'renewal');

    // Rzeczywista migracja 0009: claim/result i audit log w jednym batchu D1.
    const guildId = noweId();
    const roleId = noweId();
    await zapytaj(
      'INSERT INTO guild_configs (broadcaster_id, guild_id, subscriber_role_id, configured_by_discord_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [broadcasterId, guildId, roleId, discordId, teraz, teraz],
    );
    const grantInsert = await zapytaj(
      "INSERT INTO role_grants (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id, status, desired_state, operation_generation, attempt_count, next_retry_at_ms, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 'pending_revoke', 'revoke', 1, 0, 0, ?, ?)",
      [broadcasterId, guildId, discordId, kickId, roleId, teraz, teraz],
    );
    const grantId = Number(grantInsert.meta?.last_row_id);
    assert.ok(grantId > 0);
    const leaseToken = 'integration-role-lease-token-0001';
    // Izolacja kanałów: claim z cudzym broadcaster_id nie może przejąć tego wiersza.
    assert.equal(await repoD1.przejmijZadanieRoli({
      broadcasterId: '999999999999', id: grantId, generation: 1,
      leaseToken: 'integration-role-foreign-lease-0001', leaseMs: 60_000, teraz,
    }), false);
    assert.equal(await repoD1.przejmijZadanieRoli({
      broadcasterId, id: grantId, generation: 1, leaseToken, leaseMs: 60_000, teraz,
    }), true);
    assert.equal(await repoD1.zakonczZadanieRoli({
      broadcasterId, id: grantId, generation: 1, leaseToken, status: 'revoked', teraz: teraz + 1,
    }), true);
    const grantState = await zapytaj(
      'SELECT status, revoked_at_ms FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [grantId, broadcasterId],
    );
    assert.equal(grantState.results?.[0]?.status, 'revoked');
    assert.equal(Number(grantState.results?.[0]?.revoked_at_ms), teraz + 1);

    // Targeted reconcile musi wykonać się na rzeczywistym D1 z poprawną liczbą bindów.
    const targetedChanged = await repoD1.uzgodnijRoleSubskrybenta({
      broadcasterId, guildId, discordUserId: discordId, teraz: teraz + 2,
    });
    assert.equal(targetedChanged, 1);
    const targetedState = await zapytaj(
      'SELECT status, desired_state FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [grantId, broadcasterId],
    );
    assert.equal(targetedState.results?.[0]?.status, 'pending_grant');
    assert.equal(targetedState.results?.[0]?.desired_state, 'grant');

    // Nowsza intencja targeted reconcile nie może zwolnić aktywnego lease starej mutacji.
    const targetedLease = 'integration-targeted-reconcile-lease-0001';
    await zapytaj(
      "UPDATE role_grants SET status = 'pending_revoke', desired_state = 'revoke', operation_generation = 2, lease_token = ?, lease_expires_at_ms = ? WHERE id = ? AND broadcaster_id = ?",
      [targetedLease, teraz + 60_000, grantId, broadcasterId],
    );
    assert.equal(await repoD1.uzgodnijRoleSubskrybenta({
      broadcasterId, guildId, discordUserId: discordId, teraz: teraz + 3,
    }), 1);
    const targetedLeaseState = await zapytaj(
      'SELECT status, desired_state, operation_generation, lease_token FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [grantId, broadcasterId],
    );
    assert.equal(targetedLeaseState.results?.[0]?.status, 'pending_grant');
    assert.equal(targetedLeaseState.results?.[0]?.desired_state, 'grant');
    assert.equal(Number(targetedLeaseState.results?.[0]?.operation_generation), 3);
    assert.equal(targetedLeaseState.results?.[0]?.lease_token, targetedLease);
    assert.equal(await repoD1.zwolnijStaleLeaseRoli({
      broadcasterId, id: grantId, generation: 2, leaseToken: targetedLease, teraz: teraz + 4,
    }), true);

    // Reconcile całego kanału również zachowuje lease przy zmianie intencji.
    const globalLease = 'integration-global-reconcile-lease-0001';
    await zapytaj(
      "UPDATE role_grants SET status = 'pending_revoke', desired_state = 'revoke', operation_generation = 4, lease_token = ?, lease_expires_at_ms = ? WHERE id = ? AND broadcaster_id = ?",
      [globalLease, teraz + 60_000, grantId, broadcasterId],
    );
    const globalChanged = await repoD1.uzgodnijRoleSubskrybentow({
      broadcasterId, teraz: teraz + 5,
    });
    assert.ok(globalChanged >= 1, 'Global reconcile musi zaktualizować co najmniej zadanie z aktywnym lease.');
    const globalLeaseState = await zapytaj(
      'SELECT status, desired_state, operation_generation, lease_token FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [grantId, broadcasterId],
    );
    assert.equal(globalLeaseState.results?.[0]?.status, 'pending_grant');
    assert.equal(globalLeaseState.results?.[0]?.desired_state, 'grant');
    assert.equal(Number(globalLeaseState.results?.[0]?.operation_generation), 5);
    assert.equal(globalLeaseState.results?.[0]?.lease_token, globalLease);
    assert.equal(await repoD1.zwolnijStaleLeaseRoli({
      broadcasterId, id: grantId, generation: 4, leaseToken: globalLease, teraz: teraz + 6,
    }), true);

    // Rejoin ma wybudzić retry natychmiast, nie dopiero po starym backoffie.
    await zapytaj(
      "UPDATE role_grants SET status = 'retry', next_retry_at_ms = ?, attempt_count = 3, last_error = 'temporary failure' WHERE id = ? AND broadcaster_id = ?",
      [teraz + 3_600_000, grantId, broadcasterId],
    );
    const woken = await repoD1.obudzZadaniaRoli({
      broadcasterId, guildId, discordUserId: discordId, teraz: teraz + 3,
    });
    assert.equal(woken, 1);
    const wokenState = await zapytaj(
      'SELECT status, next_retry_at_ms, attempt_count, last_error FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [grantId, broadcasterId],
    );
    assert.equal(wokenState.results?.[0]?.status, 'pending_grant');
    assert.equal(Number(wokenState.results?.[0]?.next_retry_at_ms), 0);
    assert.equal(Number(wokenState.results?.[0]?.attempt_count), 0);
    assert.equal(wokenState.results?.[0]?.last_error, null);

    // Nowsza generacja nie może być blokowana przez zakończone, ale spóźnione zadanie.
    const staleRoleId = noweId();
    const staleGrant = await zapytaj(
      "INSERT INTO role_grants (broadcaster_id, guild_id, discord_user_id, kick_user_id, role_id, status, desired_state, operation_generation, attempt_count, next_retry_at_ms, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 'pending_revoke', 'revoke', 1, 0, 0, ?, ?)",
      [broadcasterId, guildId, discordId, kickId, staleRoleId, teraz, teraz],
    );
    const staleGrantId = Number(staleGrant.meta?.last_row_id);
    const staleLease = 'integration-role-stale-lease-0001';
    assert.equal(await repoD1.przejmijZadanieRoli({
      broadcasterId, id: staleGrantId, generation: 1, leaseToken: staleLease, leaseMs: 60_000, teraz,
    }), true);
    await zapytaj(
      "UPDATE role_grants SET status = 'pending_grant', desired_state = 'grant', operation_generation = 2 WHERE id = ? AND broadcaster_id = ?",
      [staleGrantId, broadcasterId],
    );
    assert.equal(await repoD1.zwolnijStaleLeaseRoli({
      broadcasterId, id: staleGrantId, generation: 1, leaseToken: staleLease, teraz: teraz + 2,
    }), true);
    const staleLeaseState = await zapytaj(
      'SELECT status, operation_generation, lease_token FROM role_grants WHERE id = ?',
      [staleGrantId],
    );
    assert.equal(staleLeaseState.results?.[0]?.status, 'pending_grant');
    assert.equal(Number(staleLeaseState.results?.[0]?.operation_generation), 2);
    assert.equal(staleLeaseState.results?.[0]?.lease_token, null);
    assert.equal(await repoD1.przejmijZadanieRoli({
      broadcasterId, id: staleGrantId, generation: 2, leaseToken: 'integration-role-stale-lease-0002',
      leaseMs: 60_000, teraz: teraz + 3,
    }), true);

    const grantAudit = await zapytaj(
      "SELECT action, target_type, target_id FROM audit_log WHERE broadcaster_id = ? AND action = 'role_grant.revoked' AND target_id = ?",
      [broadcasterId, String(grantId)],
    );
    assert.equal(grantAudit.results?.length, 1, 'Zakończenie revoke musi zapisać audit_log.');

    // Zmiana roli serwera nie może zwolnić aktywnego lease starej roli.
    const configuredRoleId = noweId();
    const configLease = 'integration-config-role-lease-0001';
    await zapytaj(
      "UPDATE role_grants SET status = 'pending_grant', desired_state = 'grant', operation_generation = 10, lease_token = ?, lease_expires_at_ms = ? WHERE id = ? AND broadcaster_id = ?",
      [configLease, teraz + 60_000, grantId, broadcasterId],
    );
    await repoD1.ustawRole({
      broadcasterId, guildId, roleId: configuredRoleId, actorId: discordId,
    });
    const configuredOldRole = await zapytaj(
      'SELECT status, desired_state, operation_generation, lease_token FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [grantId, broadcasterId],
    );
    assert.equal(configuredOldRole.results?.[0]?.status, 'pending_revoke');
    assert.equal(configuredOldRole.results?.[0]?.desired_state, 'revoke');
    assert.equal(Number(configuredOldRole.results?.[0]?.operation_generation), 11);
    assert.equal(configuredOldRole.results?.[0]?.lease_token, configLease);
    const configuredNewRole = await zapytaj(
      'SELECT status, desired_state FROM role_grants WHERE broadcaster_id = ? AND guild_id = ? AND discord_user_id = ? AND kick_user_id = ? AND role_id = ?',
      [broadcasterId, guildId, discordId, kickId, configuredRoleId],
    );
    assert.equal(configuredNewRole.results?.[0]?.status, 'pending_grant');
    assert.equal(configuredNewRole.results?.[0]?.desired_state, 'grant');
    assert.equal(await repoD1.zwolnijStaleLeaseRoli({
      broadcasterId, id: grantId, generation: 10, leaseToken: configLease, teraz: teraz + 10,
    }), true);

    // Relink A→B zachowuje lease revoke dla A; unlink zachowuje lease revoke dla B.
    const relinkKickId = noweId();
    const relinkNick = 'relinked-user';
    await zapytaj(
      'INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [broadcasterId, `id:${relinkKickId}`, relinkKickId, relinkNick, teraz + 300_000, 'channel.subscription.new', teraz],
    );
    const oldIdentityRole = await zapytaj(
      'SELECT id FROM role_grants WHERE broadcaster_id = ? AND guild_id = ? AND discord_user_id = ? AND kick_user_id = ? AND role_id = ?',
      [broadcasterId, guildId, discordId, kickId, configuredRoleId],
    );
    const oldIdentityGrantId = Number(oldIdentityRole.results?.[0]?.id);
    const relinkLease = 'integration-relink-lease-0001';
    await zapytaj(
      "UPDATE role_grants SET status = 'pending_grant', desired_state = 'grant', operation_generation = 20, lease_token = ?, lease_expires_at_ms = ? WHERE id = ? AND broadcaster_id = ?",
      [relinkLease, teraz + 60_000, oldIdentityGrantId, broadcasterId],
    );
    await repoD1.polaczKonto({
      broadcasterId, discordUserId: discordId, kickUserId: relinkKickId,
      kickUsername: relinkNick, actorId: discordId,
    });
    const relinkOldState = await zapytaj(
      'SELECT status, desired_state, operation_generation, lease_token FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [oldIdentityGrantId, broadcasterId],
    );
    assert.equal(relinkOldState.results?.[0]?.status, 'pending_revoke');
    assert.equal(relinkOldState.results?.[0]?.desired_state, 'revoke');
    assert.equal(Number(relinkOldState.results?.[0]?.operation_generation), 21);
    assert.equal(relinkOldState.results?.[0]?.lease_token, relinkLease);
    assert.equal(await repoD1.zwolnijStaleLeaseRoli({
      broadcasterId, id: oldIdentityGrantId, generation: 20, leaseToken: relinkLease, teraz: teraz + 11,
    }), true);

    const newIdentityRole = await zapytaj(
      'SELECT id, status, desired_state FROM role_grants WHERE broadcaster_id = ? AND guild_id = ? AND discord_user_id = ? AND kick_user_id = ? AND role_id = ?',
      [broadcasterId, guildId, discordId, relinkKickId, configuredRoleId],
    );
    const newIdentityGrantId = Number(newIdentityRole.results?.[0]?.id);
    assert.ok(newIdentityGrantId > 0);
    assert.equal(newIdentityRole.results?.[0]?.status, 'pending_grant');
    assert.equal(newIdentityRole.results?.[0]?.desired_state, 'grant');
    const unlinkLease = 'integration-unlink-lease-0001';
    await zapytaj(
      "UPDATE role_grants SET operation_generation = 30, lease_token = ?, lease_expires_at_ms = ? WHERE id = ? AND broadcaster_id = ?",
      [unlinkLease, teraz + 60_000, newIdentityGrantId, broadcasterId],
    );
    assert.equal(await repoD1.odlaczKonto({
      broadcasterId, discordUserId: discordId, expectedKickUserId: relinkKickId,
    }), true);
    const unlinkState = await zapytaj(
      'SELECT status, desired_state, operation_generation, lease_token FROM role_grants WHERE id = ? AND broadcaster_id = ?',
      [newIdentityGrantId, broadcasterId],
    );
    assert.equal(unlinkState.results?.[0]?.status, 'pending_revoke');
    assert.equal(unlinkState.results?.[0]?.desired_state, 'revoke');
    assert.equal(Number(unlinkState.results?.[0]?.operation_generation), 31);
    assert.equal(unlinkState.results?.[0]?.lease_token, unlinkLease);
    assert.equal(await repoD1.zwolnijStaleLeaseRoli({
      broadcasterId, id: newIdentityGrantId, generation: 30, leaseToken: unlinkLease, teraz: teraz + 12,
    }), true);
    assert.equal(await repoD1.pobierzPowiazanie({
      broadcasterId, discordUserId: discordId,
    }), null);

    await assert.rejects(
      zapytaj('DELETE FROM channels WHERE broadcaster_id = ?', [broadcasterId]),
      /FOREIGN KEY constraint failed/i,
      'Kanał nie może zostać usunięty, dopóki istnieje trwały rekord role_grants.',
    );

    const fk = await zapytaj('PRAGMA foreign_key_check');
    assert.deepEqual(fk.results, [], 'Baza nie może zawierać naruszeń kluczy obcych.');

  } finally {
    // Zawsze wykonujemy DELETE: timeout odpowiedzi INSERT nie dowodzi, że zapis nie doszedł do D1.
    await zapytaj('DELETE FROM role_grants WHERE broadcaster_id = ?', [broadcasterId]);
    await zapytaj('DELETE FROM channels WHERE broadcaster_id = ?', [broadcasterId]);

    // Weryfikacja CASCADE jest wykonywana również po nieudanym asercie testu.
    for (const tabela of [
      'guild_configs', 'account_links', 'subscriptions', 'webhook_events',
      'audit_log', 'migration_runs', 'migration_items', 'role_grants',
    ]) {
      const wynik = await zapytaj(`SELECT COUNT(*) AS liczba FROM ${tabela} WHERE broadcaster_id = ?`, [broadcasterId]);
      assert.equal(Number(wynik.results?.[0]?.liczba || 0), 0, `CASCADE nie wyczyścił tabeli ${tabela}.`);
    }
    const kanal = await zapytaj(
      'SELECT COUNT(*) AS liczba FROM channels WHERE broadcaster_id = ?',
      [broadcasterId],
    );
    assert.equal(Number(kanal.results?.[0]?.liczba || 0), 0, 'Rekord kanału testowego pozostał w D1.');
  }
});
