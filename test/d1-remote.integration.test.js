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


async function zastosujMigracjeGrantLedger() {
  const sql = await readFile(new URL('../migrations/0009_role_grants.sql', import.meta.url), 'utf8');
  const polecenia = sql.split(';')
    .map((statement) => statement.trim())
    .filter((statement) => /^(?:--[^\\n]*\\n\\s*)*(?:CREATE TABLE|CREATE UNIQUE INDEX|CREATE INDEX)/i.test(statement))
    .map((statement) => ({ sql: statement }));
  assert.equal(polecenia.length, 5, 'Migracja 0009 musi zawierać tabelę i cztery indeksy.');
  await batchuj(polecenia);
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

test('rzeczywisty D1: ograniczenia, źródła, deduplikacja i CASCADE', {
  skip: !skonfigurowano && 'Ustaw CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN i D1_TEST_DATABASE_ID.',
}, async () => {
  await sprawdzBazeTestowa();
  // Migracje testowe są stosowane wyłącznie do zweryfikowanej bazy testowej.
  await zapewnijMigracjeWebhookLease();
  await zastosujMigracjeGrantLedger();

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

    await zapytaj(
      'INSERT INTO subscriptions (broadcaster_id, subscriber_key, kick_user_id, kick_username, expires_at_ms, source, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [broadcasterId, `id:${kickId}`, kickId, 'integration-user', teraz + 300_000, 'channel.subscription.new', teraz],
    );
    await zapytaj(
      'INSERT INTO guild_configs (broadcaster_id, guild_id, subscriber_role_id, configured_by_discord_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      [broadcasterId, '44556677889900112', '55667788990011223', discordId, teraz, teraz],
    );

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

    const grant = await repoD1.utworzGrantRoli({
      broadcasterId, guildId: '44556677889900112', discordUserId: discordId,
      kickUserId: kickId, roleId: '55667788990011223',
    });
    assert.equal(grant?.status, 'pending_grant', 'Wiarygodny aktywny link musi utworzyć trwały grant.');

    // Dwa niezależne procesy próbują przejąć ten sam job: dokładnie jeden dostaje lease.
    const claims = await Promise.all([
      repoD1.przejmijGrantRoli({ broadcasterId, leaseMs: 30_000 }),
      repoD1.przejmijGrantRoli({ broadcasterId, leaseMs: 30_000 }),
    ]);
    const acquired = claims.filter(Boolean);
    assert.equal(acquired.length, 1, 'Jeden grant nie może być równocześnie własnością dwóch workerów.');
    const firstLease = acquired[0];

    // Symulujemy crash worker-a: lease wygasa, drugi worker przejmuje grant.
    await zapytaj(
      'UPDATE role_grants SET lease_expires_at_ms = ? WHERE grant_id = ?',
      [Date.now() - 1, grant.grant_id],
    );
    const secondLease = await repoD1.przejmijGrantRoli({ broadcasterId, leaseMs: 30_000 });
    assert.ok(secondLease, 'Wygasły lease musi pozwolić na ponowne przejęcie zadania.');
    assert.notEqual(secondLease.lease_token, firstLease.lease_token, 'Nowy worker musi otrzymać nowy fencing token.');

    // Relink w trakcie nadawania unieważnia stary grant i token.
    const replacementKickId = noweId();
    await repoD1.polaczKonto({
      broadcasterId, discordUserId: discordId, kickUserId: replacementKickId,
      kickUsername: 'replacement-user', actorId: discordId,
    });
    const staleFinalize = await repoD1.potwierdzNadanieGrantRoli({
      grantId: grant.grant_id, leaseToken: secondLease.lease_token,
    });
    assert.equal(staleFinalize, null, 'Worker nie może potwierdzić nadania po relinku.');
    const grantAfterRelink = await zapytaj(
      'SELECT status, lease_token, lease_expires_at_ms FROM role_grants WHERE grant_id = ?',
      [grant.grant_id],
    );
    assert.equal(grantAfterRelink.results?.[0]?.status, 'blocked');
    assert.equal(grantAfterRelink.results?.[0]?.lease_token, null);
    assert.equal(grantAfterRelink.results?.[0]?.lease_expires_at_ms, null);

    // Przywracamy fixture, aby pozostałe scenariusze integracyjne nadal badały pierwotny link.
    await repoD1.polaczKonto({
      broadcasterId, discordUserId: discordId, kickUserId: kickId,
      kickUsername: 'integration-user', actorId: discordId,
    });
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

    const fk = await zapytaj('PRAGMA foreign_key_check');
    assert.deepEqual(fk.results, [], 'Baza nie może zawierać naruszeń kluczy obcych.');

  } finally {
    // Zawsze wykonujemy DELETE: timeout odpowiedzi INSERT nie dowodzi, że zapis nie doszedł do D1.
    await zapytaj('DELETE FROM role_grants WHERE broadcaster_id = ?', [broadcasterId]);
    await zapytaj('DELETE FROM channels WHERE broadcaster_id = ?', [broadcasterId]);

    // Weryfikacja CASCADE jest wykonywana również po nieudanym asercie testu.
    for (const tabela of [
      'role_grants', 'guild_configs', 'account_links', 'subscriptions', 'webhook_events',
      'audit_log', 'migration_runs', 'migration_items',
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
