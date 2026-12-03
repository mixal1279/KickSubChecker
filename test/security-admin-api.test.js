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
