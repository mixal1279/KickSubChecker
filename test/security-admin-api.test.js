import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';

const workerUrl = 'https://worker.test/api/admin/migrate-kv';

function utworzEnv(overrides = {}) {
  const tokenWrites = [];
  return {
    tokenWrites,
    KICK_BROADCASTER_ID: '123456789',
    SUBS_KV: {
      async get(key) { return key === 'config:broadcaster_id' ? '123456789' : null; },
    },
    OAUTH_TOKENS: {
      getByName(nazwa) {
        if (nazwa === 'cutover-registry') {
          return {
            async pobierzGlobalnyStanCutoveru() { return null; },
            async oznaczGlobalnyCutoverD1() { return true; },
          };
        }
        if (nazwa.startsWith('cutover-')) {
          return {
            async pobierzStanCutoveru() { return null; },
            async oznaczCutoverD1() { return true; },
          };
        }
        if (nazwa.startsWith('token-')) {
          return {
            async zapisz(token, typ, dane, wygasaAt) {
              tokenWrites.push({ token, typ, dane, wygasaAt });
              return true;
            },
          };
        }
        return {};
      },
    },
    ...overrides,
  };
}

test('sekret bota nie autoryzuje migracji administracyjnej', async () => {
  const response = await worker.fetch(new Request(workerUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret' },
  }), utworzEnv({ BOT_API_SECRET: 'bot-secret' }));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});

test('migracja wymaga osobnego ADMIN_API_SECRET', async () => {
  const response = await worker.fetch(new Request(workerUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin-secret' },
  }), utworzEnv({ ADMIN_API_SECRET: 'admin-secret' }));

  // Autoryzacja przechodzi; brak bindingu D1 zatrzymuje żądanie przed jakimkolwiek zapisem.
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'd1_not_configured' });
});

test('sekret administracyjny nie daje dostępu do zwykłego API bota', async () => {
  const response = await worker.fetch(new Request('https://worker.test/api/check?username=testuser', {
    headers: { Authorization: 'Bearer admin-secret' },
  }), utworzEnv({ ADMIN_API_SECRET: 'admin-secret' }));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});


test('brak ADMIN_API_SECRET odmawia migracji przed dostępem do usług', async () => {
  const response = await worker.fetch(new Request(workerUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin-secret' },
  }), { BOT_API_SECRET: 'admin-secret' });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});


test('sekret bota nie pozwala tworzyć administracyjnych linków OAuth właściciela', async () => {
  const response = await worker.fetch(new Request('https://worker.test/api/owner/start', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret' },
  }), utworzEnv({ BOT_API_SECRET: 'bot-secret' }));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});

test('sekret bota nie pozwala rejestrować webhooków Kick', async () => {
  const response = await worker.fetch(new Request('https://worker.test/register-events', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret' },
  }), utworzEnv({ BOT_API_SECRET: 'bot-secret' }));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});

test('ADMIN_API_SECRET autoryzuje tworzenie linku OAuth właściciela i zapisuje owner-start state', async () => {
  const env = utworzEnv({ ADMIN_API_SECRET: 'admin-secret' });
  const response = await worker.fetch(new Request('https://worker.test/api/owner/start', {
    method: 'POST',
    headers: { Authorization: 'Bearer admin-secret' },
  }), env);

  assert.equal(response.status, 200);
  const body = await response.json();
  const ownerToken = new URL(body.url).searchParams.get('owner_token');
  assert.ok(ownerToken);
  assert.equal(env.tokenWrites.length, 1);
  assert.equal(env.tokenWrites[0].token, ownerToken);
  assert.equal(env.tokenWrites[0].typ, 'owner-start');
  assert.ok(env.tokenWrites[0].wygasaAt > Date.now());
});

test('migrator odrzuca nieobsługiwane parametry query', async () => {
  const response = await worker.fetch(new Request(workerUrl + '?broadcaster_id=999999999', {
    method: 'POST',
    headers: { Authorization: 'Bearer admin-secret' },
  }), { ADMIN_API_SECRET: 'admin-secret' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_query_parameter' });
});

test('migrator odrzuca body zamiast ignorować niezwalidowane dane', async () => {
  const response = await worker.fetch(new Request(workerUrl + '?dry_run=true', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer admin-secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ broadcaster_id: '999999999', dry_run: false }),
  }), { ADMIN_API_SECRET: 'admin-secret' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'unexpected_request_body' });
});

test('migrator odrzuca powtórzony parametr dry_run', async () => {
  const response = await worker.fetch(new Request(workerUrl + '?dry_run=true&dry_run=false', {
    method: 'POST',
    headers: { Authorization: 'Bearer admin-secret' },
  }), { ADMIN_API_SECRET: 'admin-secret' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_dry_run' });
});


test('import odrzuca cursory przeznaczone wyłącznie dla dry-run', async () => {
  const response = await worker.fetch(new Request(workerUrl + '?dry_run=false&links_cursor=abc', {
    method: 'POST',
    headers: { Authorization: 'Bearer admin-secret' },
  }), { ADMIN_API_SECRET: 'admin-secret' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'pagination_only_available_for_dry_run' });
});

test('dry-run odrzuca cursor i flage ukończenia tego samego prefiksu jednocześnie', async () => {
  const response = await worker.fetch(new Request(workerUrl + '?dry_run=true&links_done=true&links_cursor=abc', {
    method: 'POST',
    headers: { Authorization: 'Bearer admin-secret' },
  }), { ADMIN_API_SECRET: 'admin-secret' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'conflicting_pagination_parameters' });
});


test('identyczny sekret bota i administratora blokuje dostęp administracyjny', async () => {
  const response = await worker.fetch(new Request(workerUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer shared-secret' },
  }), {
    ADMIN_API_SECRET: 'shared-secret',
    BOT_API_SECRET: 'shared-secret',
  });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});


test('read-only API endpoints reject methods other than GET', async () => {
  for (const path of [
    '/api/check?username=testuser',
    '/api/link?discord_id=123456789012345678',
    '/api/links',
  ]) {
    const response = await worker.fetch(new Request(`https://worker.test${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bot-secret' },
    }), utworzEnv({ BOT_API_SECRET: 'bot-secret' }));
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('Allow'), 'GET');
    assert.deepEqual(await response.json(), { error: 'method_not_allowed' });
  }
});

test('link start requires small JSON body with a string Discord ID', async () => {
  const cases = [
    { headers: { 'Content-Type': 'text/plain' }, body: '{"discord_id":"123456789012345678"}', status: 415, error: 'content_type_must_be_json' },
    { headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(1025), status: 413, error: 'payload_too_large' },
    { headers: { 'Content-Type': 'application/json' }, body: '{"discord_id":123456789012345678}', status: 400, error: 'invalid_discord_id' },
    { headers: { 'Content-Type': 'application/json' }, body: '{"discord_id":"123456789012345678","extra":true}', status: 400, error: 'invalid_request_body' },
  ];
  for (const item of cases) {
    const response = await worker.fetch(new Request('https://worker.test/api/link/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer bot-secret', ...item.headers },
      body: item.body,
    }), utworzEnv({ BOT_API_SECRET: 'bot-secret' }));
    assert.equal(response.status, item.status);
    assert.deepEqual(await response.json(), { error: item.error });
  }
});


function utworzFakeRoleDb({ firstRow = null, rows = [], changes = 1 } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            sql, args,
            async first() { calls.push({ type: 'first', sql, args }); return firstRow; },
            async all() { calls.push({ type: 'all', sql, args }); return { success: true, results: rows }; },
            async run() { calls.push({ type: 'run', sql, args }); return { success: true, meta: { changes } }; },
          };
        },
      };
    },
    async batch(statements) {
      calls.push({ type: 'batch', statements });
      return statements.map(() => ({ success: true, meta: { changes } }));
    },
  };
}

function utworzRoleEnv(db, overrides = {}) {
  const env = utworzEnv({
    D1_ENABLED: 'true',
    DB: db,
    BOT_API_SECRET: 'bot-secret',
    ...overrides,
  });
  const originalKvGet = env.SUBS_KV.get.bind(env.SUBS_KV);
  env.SUBS_KV.get = async (key) => key === 'config:broadcaster_username'
    ? 'ljaylive'
    : originalKvGet(key);
  const original = env.OAUTH_TOKENS.getByName;
  env.OAUTH_TOKENS.getByName = (name) => {
    if (name === 'cutover-registry') {
      return { async pobierzGlobalnyStanCutoveru() { return { backend: 'd1', broadcaster_id: '123456789' }; }, async oznaczGlobalnyCutoverD1() { return true; } };
    }
    if (name.startsWith('cutover-')) {
      return { async pobierzStanCutoveru() { return 'd1'; }, async oznaczCutoverD1() { return true; } };
    }
    if (name.startsWith('rate-limit-')) {
      return { async consumujLimitZadania() { return { allowed: true, retryAfterMs: 0 }; } };
    }
    return original(name);
  };
  return env;
}

test('role queue API requires bot authentication', async () => {
  const db = utworzFakeRoleDb();
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants'), utworzRoleEnv(db, { BOT_API_SECRET: 'bot-secret' }));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
  assert.equal(db.calls.length, 0);
});

test('role queue rejects invalid pagination before D1 query', async () => {
  const db = utworzFakeRoleDb();
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants?limit=999', { headers: { Authorization: 'Bearer bot-secret' } }), utworzRoleEnv(db));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_pagination' });
  assert.equal(db.calls.length, 0);
});

test('role queue returns only due tasks from the configured broadcaster', async () => {
  const task = { id: 7, guild_id: '12345678901234567', discord_user_id: '22345678901234567', kick_user_id: '98765', role_id: '32345678901234567', desired_state: 'revoke', operation_generation: 2 };
  const db = utworzFakeRoleDb({ rows: [task] });
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants?limit=20', { headers: { Authorization: 'Bearer bot-secret' } }), utworzRoleEnv(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { tasks: [task], next_cursor: null });
  const query = db.calls.find((call) => call.type === 'all');
  assert.ok(query);
  assert.deepEqual(query.args.slice(0, 1), ['123456789']);
  assert.deepEqual(query.args.slice(-2), [0, 20]);
});

test('role task claim returns a one-time lease only for a valid generation', async () => {
  const db = utworzFakeRoleDb({ changes: 1 });
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/claim', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 7, operation_generation: 2 }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.claimed, true);
  assert.match(body.lease_token, /^[A-Za-z0-9_-]{20,200}$/);
  // Rozwiązanie broadcastera może wykonać wcześniej idempotentny upsert kanału,
  // więc claim wyszukujemy po treści, a nie po pozycji wywołania.
  const claim = db.calls.find((call) => call.type === 'run'
    && /UPDATE role_grants\s+SET lease_token = \?/.test(call.sql));
  assert.ok(claim, 'claim musi być jednym warunkowym UPDATE role_grants');
  assert.match(claim.sql, /WHERE broadcaster_id = \? AND id = \? AND operation_generation = \?/);
  // args: lease, expires, now, broadcaster_id (z konfiguracji Workera), id, generation, ...
  assert.equal(claim.args[3], '123456789');
  assert.equal(claim.args[4], 7);
  assert.equal(claim.args[5], 2);
});

test('role task claim ignores broadcaster_id smuggled in the request body', async () => {
  const db = utworzFakeRoleDb({ changes: 1 });
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/claim', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 7, operation_generation: 2, broadcaster_id: '999999999' }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 400);
  assert.equal(db.calls.some((call) => /UPDATE role_grants/.test(call.sql || '')), false);
});

test('release-stale endpoint releases only an authenticated stale lease', async () => {
  const db = utworzFakeRoleDb({ changes: 1 });
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/release-stale', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 7, operation_generation: 2, lease_token: 'abcdefghijklmnopqrstuvwx123456',
    }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { released: true });
  const batch = db.calls.find((call) => call.type === 'batch'
    && call.statements.some((statement) => /role_grant\.stale_lease_released/.test(statement.sql)));
  assert.ok(batch);
  assert.match(batch.statements[0].sql, /operation_generation <>/);
  assert.match(batch.statements[1].sql, /lease_expires_at_ms >/);
});

test('role task result rejects an excessive lease quarantine value', async () => {
  const db = utworzFakeRoleDb();
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/result', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 7, operation_generation: 2, lease_token: 'abcdefghijklmnopqrstuvwx123456',
      status: 'retry', lease_hold_ms: 999999,
    }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_request_body' });
  assert.equal(db.calls.length, 0);
});

test('role task result rejects replay after lease is no longer valid', async () => {
  const db = utworzFakeRoleDb({ changes: 0 });
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/result', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 7, operation_generation: 2, lease_token: 'abcdefghijklmnopqrstuvwx123456',
      status: 'revoked',
    }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { saved: false });
});

test('unlink endpoint creates durable revoke before confirming success', async () => {
  const db = utworzFakeRoleDb({
    firstRow: { discord_user_id: '22345678901234567', kick_user_id: '98765', kick_username: 'viewer' },
  });
  const response = await worker.fetch(new Request('https://worker.test/api/link/unlink', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: '22345678901234567', actor_id: '22345678901234567' }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { unlinked: true, revoke_queued: true });
  const batch = db.calls.find((call) => call.type === 'batch' && call.statements.some((statement) => /INSERT INTO role_grants/.test(statement.sql)));
  assert.ok(batch);
  assert.equal(batch.statements.length, 3);
  assert.match(batch.statements[0].sql, /INSERT INTO role_grants/);
  assert.match(batch.statements[0].sql, /pending_revoke/);
  assert.match(batch.statements[1].sql, /INSERT INTO audit_log/);
  assert.match(batch.statements[1].sql, /kick_user_id = \\?/);
  assert.match(batch.statements[2].sql, /DELETE FROM account_links/);
  assert.match(batch.statements[2].sql, /kick_user_id = \\?/);
});

test('unlink conflict after concurrent relink leaves the newer account untouched', async () => {
  const db = utworzFakeRoleDb({
    firstRow: { discord_user_id: '22345678901234567', kick_user_id: '98765', kick_username: 'viewer' },
    changes: 0,
  });
  const response = await worker.fetch(new Request('https://worker.test/api/link/unlink', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: '22345678901234567', actor_id: '22345678901234567' }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'link_changed_retry' });
  const batch = db.calls.find((call) => call.type === 'batch'
    && call.statements.some((statement) => /INSERT INTO role_grants/.test(statement.sql)));
  assert.ok(batch);
  assert.match(batch.statements[0].sql, /al.kick_user_id = \\?/);
  assert.match(batch.statements[1].sql, /kick_user_id = \\?/);
  assert.match(batch.statements[2].sql, /kick_user_id = \\?/);
});

test('unlink endpoint rejects an actor attempting to unlink another Discord user', async () => {
  const db = utworzFakeRoleDb();
  const response = await worker.fetch(new Request('https://worker.test/api/link/unlink', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      discord_id: '22345678901234567',
      actor_id: '32345678901234567',
    }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'forbidden' });
  assert.equal(db.calls.length, 0);
});

test('unlink endpoint refuses malformed and unauthorized targets', async () => {
  const db = utworzFakeRoleDb();
  const malformed = await worker.fetch(new Request('https://worker.test/api/link/unlink', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: 'someone-else' }),
  }), utworzRoleEnv(db));
  assert.equal(malformed.status, 400);
  assert.equal(db.calls.length, 0);

  const unauthorized = await worker.fetch(new Request('https://worker.test/api/link/unlink', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: '22345678901234567', actor_id: '22345678901234567' }),
  }), utworzRoleEnv(db));
  assert.equal(unauthorized.status, 401);
  assert.equal(db.calls.length, 0);
});


test('rejoin wake endpoint resets only grant intents for the supplied guild and member', async () => {
  const db = utworzFakeRoleDb({ changes: 1 });
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/wake', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ guild_id: '12345678901234567', discord_id: '22345678901234567' }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { woken: 1 });
  const update = db.calls.find((call) => call.type === 'run' && /UPDATE role_grants/.test(call.sql));
  assert.ok(update);
  assert.match(update.sql, /desired_state = 'grant'/);
  assert.match(update.sql, /guild_id = \\?/);
});

test('rejoin wake endpoint rejects extra client-controlled fields', async () => {
  const db = utworzFakeRoleDb();
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/wake', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ guild_id: '12345678901234567', discord_id: '22345678901234567', kick_user_id: '99999' }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_request_body' });
  assert.equal(db.calls.length, 0);
});


test('targeted role reconcile accepts only a guild and Discord member scope', async () => {
  const db = utworzFakeRoleDb({ changes: 1 });
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/reconcile', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ guild_id: '12345678901234567', discord_id: '22345678901234567' }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reconciled: true, scope: 'member', changed: 1 });
  const update = db.calls.find((call) => call.type === 'run' && /UPDATE role_grants/.test(call.sql));
  assert.ok(update);
  assert.match(update.sql, /role_id = \(/);
  assert.deepEqual(update.args.slice(5, 8), ['123456789', '12345678901234567', '22345678901234567']);
});

test('targeted role reconcile rejects extra fields and malformed IDs', async () => {
  const db = utworzFakeRoleDb();
  const response = await worker.fetch(new Request('https://worker.test/api/role-grants/reconcile', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guild_id: '12345678901234567', discord_id: '22345678901234567', kick_user_id: '98765',
    }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_request_body' });
  assert.equal(db.calls.length, 0);
});

test('per-guild role configuration is persisted through D1 and audited', async () => {
  const db = utworzFakeRoleDb();
  const response = await worker.fetch(new Request('https://worker.test/api/guild-config/role', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guild_id: '12345678901234567',
      role_id: '32345678901234567',
      actor_id: '22345678901234567',
    }),
  }), utworzRoleEnv(db));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    configured: true,
    guild_id: '12345678901234567',
    role_id: '32345678901234567',
  });
  const batch = db.calls.find((call) => call.type === 'batch'
    && call.statements.some((statement) => /INSERT INTO guild_configs/.test(statement.sql)));
  assert.ok(batch);
  assert.equal(batch.statements.length, 4);
  assert.match(batch.statements[0].sql, /INSERT INTO role_grants/);
  assert.match(batch.statements[1].sql, /INSERT INTO guild_configs/);
  assert.match(batch.statements[2].sql, /INSERT INTO role_grants/);
  assert.match(batch.statements[3].sql, /INSERT INTO audit_log/);
  assert.deepEqual(batch.statements[1].args.slice(0, 4), [
    '123456789', '12345678901234567', '32345678901234567', '22345678901234567',
  ]);
});

test('per-guild role configuration rejects unauthorized and client-controlled payloads', async () => {
  const db = utworzFakeRoleDb();
  const unauthorized = await worker.fetch(new Request('https://worker.test/api/guild-config/role', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guild_id: '12345678901234567',
      role_id: '32345678901234567',
      actor_id: '22345678901234567',
    }),
  }), utworzRoleEnv(db));
  assert.equal(unauthorized.status, 401);

  const invalid = await worker.fetch(new Request('https://worker.test/api/guild-config/role', {
    method: 'POST',
    headers: { Authorization: 'Bearer bot-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guild_id: '12345678901234567',
      role_id: '32345678901234567',
      actor_id: '22345678901234567',
      broadcaster_id: '999999999',
    }),
  }), utworzRoleEnv(db));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'invalid_request_body' });
  assert.equal(db.calls.length, 0);
});
