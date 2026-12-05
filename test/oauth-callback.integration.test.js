import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';

const verifier = 'a'.repeat(64);
const state = 'StateToken_123456789012345';
const code = 'authorization-code-test';

function utworzEnv({ freeze = 'false', awariaZapisu = false } = {}) {
  const wpisy = new Map();
  const zdarzenia = [];
  const limityZadan = new Map();
  let tokeny = null;
  let licznik = 0;
  let generacjaOAuth = 0;
  const magazyn = {
    async zapisz(token, typ, dane, wygasaAt) {
      if (wpisy.has(token)) throw new Error('duplicate token');
      wpisy.set(token, { typ, dane, wygasaAt, rezerwacja: null });
      zdarzenia.push({ operacja: 'zapisz-state', token });
      return true;
    },
    async zuzyj(token, typ) {
      const wpis = wpisy.get(token);
      if (!wpis || wpis.typ !== typ || wpis.wygasaAt <= Date.now() || wpis.rezerwacja) return null;
      wpisy.delete(token);
      return wpis.dane;
    },
    async zarezerwuj(token, typ) {
      const wpis = wpisy.get(token);
      if (!wpis || wpis.typ !== typ || wpis.wygasaAt <= Date.now() || wpis.rezerwacja) return null;
      const id = `lease-${++licznik}`;
      wpis.rezerwacja = id;
      return { id, dane: wpis.dane };
    },
    async zakoncz(token, typ, id) {
      const wpis = wpisy.get(token);
      if (!wpis || wpis.typ !== typ || wpis.rezerwacja !== id) return false;
      wpisy.delete(token);
      zdarzenia.push({ operacja: 'zuzyj-state', token });
      return true;
    },
    async zwolnij(token, typ, id) {
      const wpis = wpisy.get(token);
      if (!wpis || wpis.typ !== typ || wpis.rezerwacja !== id) return false;
      wpis.rezerwacja = null;
      return true;
    },
    async pobierzTokeny() { return tokeny; },
    async zainicjujTokeny(dane) { tokeny ??= dane; return tokeny; },
    async nowaGeneracjaOAuth() { generacjaOAuth += 1; return generacjaOAuth; },
    async zapiszTokeny(dane, generacja) {
      if (awariaZapisu) throw new Error('durable object unavailable');
      if (generacja !== generacjaOAuth) return false;
      tokeny = dane;
      zdarzenia.push({ operacja: 'zapisz-tokeny' });
      return true;
    },
    async zapiszOdswiezoneTokeny() { return false; },
    async consumujLimitZadania(rateKey, limit, windowMs) {
      const now = Date.now();
      const current = limityZadan.get(rateKey);
      if (!current || current.resetAt <= now) {
        limityZadan.set(rateKey, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterMs: 0 };
      }
      if (current.count >= limit) return { allowed: false, retryAfterMs: current.resetAt - now };
      current.count += 1;
      return { allowed: true, retryAfterMs: 0 };
    },
    async zarezerwujBlokade() { return 'lock'; },
    async odnówBlokade() { return true; },
    async zwolnijBlokade() { return true; },
  };
  const kv = new Map();
  const stanyCutoveru = new Map();
  return {
    freeze,
    zdarzenia,
    wpisy,
    kv,
    pobierzTokeny: () => tokeny,
    OAUTH_TOKENS: {
      getByName(nazwa) {
        if (nazwa === 'cutover-registry') {
          return {
            async pobierzGlobalnyStanCutoveru() { return null; },
            async oznaczGlobalnyCutoverD1(id) { return { broadcaster_id: id, backend: 'd1' }; },
          };
        }
        if (nazwa.startsWith('cutover-')) {
          const broadcasterId = nazwa.slice('cutover-'.length);
          return {
            async pobierzStanCutoveru(id) {
              const stan = stanyCutoveru.get(broadcasterId);
              if (stan && stan.broadcaster_id !== id) throw new Error('broadcaster mismatch');
              return stan?.backend || null;
            },
            async oznaczCutoverD1(id) {
              if (id !== broadcasterId) throw new Error('broadcaster mismatch');
              const stan = stanyCutoveru.get(broadcasterId);
              if (stan && stan.broadcaster_id !== id) throw new Error('broadcaster mismatch');
              stanyCutoveru.set(broadcasterId, { broadcaster_id: id, backend: 'd1' });
              return true;
            },
          };
        }
        return magazyn;
      },
    },
    SUBS_KV: {
      async get(key, type) {
        const value = kv.get(key) ?? null;
        if (type === 'json' && typeof value === 'string') {
          try { return JSON.parse(value); } catch { return null; }
        }
        return value;
      },
      async put(key, value) { kv.set(key, value); zdarzenia.push({ operacja: 'kv-put', key }); },
      async delete(key) { kv.delete(key); },
      async list({ prefix, cursor, limit = 1000 }) {
        const keys = [...kv.keys()].filter((key) => key.startsWith(prefix)).sort();
        const offset = cursor ? Number(cursor) : 0;
        const page = keys.slice(offset, offset + limit);
        const nextOffset = offset + page.length;
        return {
          keys: page.map((name) => ({ name })),
          list_complete: nextOffset >= keys.length,
          ...(nextOffset >= keys.length ? {} : { cursor: String(nextOffset) }),
        };
      },
    },
    MIGRATION_WRITE_FREEZE: freeze,
    KICK_BROADCASTER_ID: '123456789',
    KICK_CLIENT_ID: 'client-id',
    KICK_CLIENT_SECRET: 'client-secret',
    REDIRECT_URI: 'https://worker.test/callback',
  };
}

async function wlaczD1(env, { uniqueConflict = false } = {}) {
  const poprzedniGetByName = env.OAUTH_TOKENS.getByName.bind(env.OAUTH_TOKENS);
  env.OAUTH_TOKENS.getByName = (nazwa) => {
    if (nazwa === 'cutover-registry') {
      return {
        async pobierzGlobalnyStanCutoveru() {
          return { broadcaster_id: '123456789', backend: 'd1' };
        },
        async oznaczGlobalnyCutoverD1() { return true; },
      };
    }
    if (nazwa === 'cutover-123456789') {
      return {
        async pobierzStanCutoveru(id) {
          assert.equal(id, '123456789');
          return 'd1';
        },
        async oznaczCutoverD1() { return true; },
      };
    }
    return poprzedniGetByName(nazwa);
  };
  const operacje = [];
  env.D1_ENABLED = 'true';
  env.DB = {
    prepare(sql) {
      return {
        sql,
        bind(...args) {
          return {
            sql, args,
            async run() {
              operacje.push({ typ: 'run', sql, args });
              return { success: true, meta: { changes: 0 } };
            },
          };
        },
      };
    },
    async batch(polecenia) {
      operacje.push({ typ: 'batch', polecenia });
      if (uniqueConflict) {
        throw new Error('UNIQUE constraint failed: account_links.broadcaster_id, account_links.kick_user_id');
      }
      return polecenia.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  env.d1Operacje = operacje;
  await env.SUBS_KV.put('config:broadcaster_id', '123456789');
  await env.SUBS_KV.put('config:broadcaster_username', 'testchannel');
}

function request(path, method = 'GET', headers = {}) {
  return new Request(`https://worker.test${path}`, { method, headers: { 'CF-Connecting-IP': '203.0.113.10', ...headers } });
}

function odpowiedzKick(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function zMockowanymFetch(fn, callback) {
  const oryginalnyFetch = globalThis.fetch;
  globalThis.fetch = fn;
  try { return await callback(); } finally { globalThis.fetch = oryginalnyFetch; }
}

function przygotujCallback(env, dane = {}) {
  env.OAUTH_TOKENS.getByName = () => env._magazyn;
}

async function dodajState(env, { owner = true, discord_id = null, expected_username = null, stateToken = state } = {}) {
  const magazyn = env.OAUTH_TOKENS.getByName('token-S');
  const generacja = owner ? await env.OAUTH_TOKENS.getByName('refresh-owner').nowaGeneracjaOAuth() : null;
  // Fixture wystawia metodę zapisu przez ten sam interfejs DO co Worker.
  return magazyn.zapisz(stateToken, 'oauth-state', {
    verifier, owner, discord_id, expected_username, created_at: Date.now(),
    ...(owner ? { generacja } : {}),
  }, Date.now() + 600_000);
}

test('freeze blokuje /ljay-live i /ljay-live/start bez tworzenia stanu OAuth', async () => {
  for (const path of ['/ljay-live', '/ljay-live/start']) {
    const env = utworzEnv({ freeze: 'true' });
    const response = await worker.fetch(request(path), env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Retry-After'), '120');
    assert.equal(env.zdarzenia.length, 0);
  }
});

test('freeze blokuje /authorize i /callback bez zużywania tokenów OAuth', async () => {
  const env = utworzEnv({ freeze: 'true' });
  const linkToken = 'LinkToken_123456789012345';
  const magazyn = env.OAUTH_TOKENS.getByName('token-S');
  await magazyn.zapisz(linkToken, 'link-start', {
    discord_id: '123456789012345678',
    created_at: Date.now(),
  }, Date.now() + 600_000);
  await dodajState(env);
  const zdarzeniaPrzed = [...env.zdarzenia];

  const authorize = await worker.fetch(
    request(`/authorize?link_token=${linkToken}`), env,
  );
  const callback = await worker.fetch(
    request(`/callback?code=${code}&state=${state}`), env,
  );

  assert.equal(authorize.status, 503);
  assert.equal(callback.status, 503);
  assert.ok(env.wpisy.has(linkToken));
  assert.ok(env.wpisy.has(state));
  assert.deepEqual(env.zdarzenia, zdarzeniaPrzed);
});

test('legacy OAuth odrzuca start bez stabilnego broadcaster ID', async () => {
  const env = utworzEnv();
  env.KICK_BROADCASTER_ID = '';
  const response = await worker.fetch(request('/ljay-live'), env);
  assert.equal(response.status, 503);
  assert.equal(env.zdarzenia.length, 0);
});

test('legacy OAuth zapisuje stabilny broadcaster ID w stanie callbacka', async () => {
  const env = utworzEnv();
  const response = await worker.fetch(request('/ljay-live'), env);
  assert.equal(response.status, 302);
  const state = new URL(response.headers.get('Location')).searchParams.get('state');
  const pending = env.wpisy.get(state);
  assert.equal(pending.dane.expected_broadcaster_id, '123456789');
  assert.ok(Number.isSafeInteger(pending.dane.generacja) && pending.dane.generacja >= 1);
});

test('legacy /ljay-live callback przechodzi walidację generacji i zapisuje tokeny właściciela', async () => {
  const env = utworzEnv();
  const start = await worker.fetch(request('/ljay-live'), env);
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const pending = env.wpisy.get(state);
  assert.ok(Number.isSafeInteger(pending.dane.generacja));

  await zMockowanymFetch(async (url, options = {}) => {
    if (String(url).includes('/oauth/token')) {
      const body = new URLSearchParams(options.body);
      assert.equal(body.get('code_verifier'), pending.dane.verifier);
      return odpowiedzKick({ access_token: 'legacy-access', refresh_token: 'legacy-refresh', expires_in: 3600 });
    }
    if (String(url).includes('/public/v1/users')) {
      return odpowiedzKick({ data: [{ user_id: '123456789', username: 'ljaylive' }] });
    }
    throw new Error('Nieoczekiwany endpoint');
  }, async () => {
    const callback = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(callback.status, 200);
  });
  assert.equal(env.pobierzTokeny().access_token, 'legacy-access');
  assert.equal(env.pobierzTokeny().refresh_token, 'legacy-refresh');
  assert.equal(await env.SUBS_KV.get('config:broadcaster_id'), '123456789');
});

test('/api/link/start ogranicza generowanie linków dla jednego konta Discord', async () => {
  const env = utworzEnv();
  env.BOT_API_SECRET = 'test-bot-secret';
  const createRequest = () => new Request('https://worker.test/api/link/start', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-bot-secret',
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.11',
    },
    body: JSON.stringify({ discord_id: '123456789012345678' }),
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await worker.fetch(createRequest(), env);
    assert.equal(response.status, 200);
  }
  const blocked = await worker.fetch(createRequest(), env);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Retry-After'), '600');
  assert.equal(env.zdarzenia.filter((event) => event.operacja === 'zapisz-state').length, 5);
});

test('/ljay-live ogranicza próby autoryzacji z jednego adresu IP', async () => {
  const env = utworzEnv();
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await worker.fetch(request('/ljay-live'), env);
    assert.equal(response.status, 302);
  }
  const blocked = await worker.fetch(request('/ljay-live'), env);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Retry-After'), '60');
  assert.equal(env.zdarzenia.filter((event) => event.operacja === 'zapisz-state').length, 5);
});

test('/ljay-live i /ljay-live/start działają bez freeze i nie żądają channel:read', async () => {
  for (const path of ['/ljay-live', '/ljay-live/start']) {
    const env = utworzEnv();
    const response = await worker.fetch(request(path), env);
    assert.equal(response.status, 302);
    const url = new URL(response.headers.get('Location'));
    assert.equal(url.searchParams.get('scope'), 'user:read events:subscribe');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('state'));
  }
});

test('OAuth widza żąda wyłącznie user:read', async () => {
  const env = utworzEnv();
  await env.OAUTH_TOKENS.getByName('token-L').zapisz(
    'LinkToken_123456789012345', 'link-start',
    { discord_id: '123456789012345678', created_at: Date.now() },
    Date.now() + 600_000,
  );
  const response = await worker.fetch(request('/authorize?link_token=LinkToken_123456789012345'), env);
  assert.equal(response.status, 302);
  const url = new URL(response.headers.get('Location'));
  assert.equal(url.searchParams.get('scope'), 'user:read');
});

test('OAuth właściciela żąda user:read i events:subscribe', async () => {
  const env = utworzEnv();
  await env.OAUTH_TOKENS.getByName('token-O').zapisz(
    'OwnerToken_123456789012345', 'owner-start',
    { created_at: Date.now() }, Date.now() + 600_000,
  );
  const response = await worker.fetch(request('/authorize?owner_token=OwnerToken_123456789012345'), env);
  assert.equal(response.status, 302);
  const url = new URL(response.headers.get('Location'));
  assert.equal(url.searchParams.get('scope'), 'user:read events:subscribe');
});

test('callback wymienia kod z poprawnym PKCE i zapisuje tokeny dopiero po weryfikacji właściciela', async () => {
  const env = utworzEnv();
  await dodajState(env);
  const wywolania = [];
  await zMockowanymFetch(async (url, options = {}) => {
    wywolania.push({ url: String(url), options });
    if (String(url).includes('/oauth/token')) {
      const body = new URLSearchParams(options.body);
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('code'), code);
      assert.equal(body.get('code_verifier'), verifier);
      assert.equal(body.get('redirect_uri'), env.REDIRECT_URI);
      return odpowiedzKick({ access_token: 'access-secret', refresh_token: 'refresh-secret', expires_in: 3600 });
    }
    if (String(url).includes('/public/v1/users')) {
      assert.equal(options.headers.Authorization, 'Bearer access-secret');
      return odpowiedzKick({ data: [{ user_id: '123456789', username: 'testowner' }] });
    }
    throw new Error('Nieoczekiwany endpoint');
  }, async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 200);
  });
  assert.equal(wywolania.length, 2);
  assert.equal(env.pobierzTokeny().access_token, 'access-secret');
  assert.equal(env.pobierzTokeny().refresh_token, 'refresh-secret');
  assert.ok(env.zdarzenia.some((x) => x.key === 'config:broadcaster_id'));
  assert.ok(env.zdarzenia.some((x) => x.key === 'config:broadcaster_username'));
});

test('callback odrzuca brakujący i nieprawidłowy state przed wywołaniem Kick', async () => {
  const env = utworzEnv();
  for (const path of ['/callback?code=abc', '/callback?code=abc&state=bad']) {
    const response = await worker.fetch(request(path), env);
    assert.equal(response.status, 400);
  }
  assert.equal(env.zdarzenia.length, 0);
  assert.equal(env.pobierzTokeny(), null);
});

test('callback odrzuca ponowne wykorzystanie zużytego state', async () => {
  const env = utworzEnv();
  await dodajState(env);
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '123456789', username: 'testowner' }] }), async () => {
    const first = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    const second = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(first.status, 200);
    assert.equal(second.status, 400);
  });
});

test('callback odrzuca niezgodny broadcaster ID zapisany w stanie OAuth', async () => {
  const env = utworzEnv();
  await dodajState(env, { owner: true });
  const dane = env.wpisy.get(state).dane;
  dane.expected_broadcaster_id = '999999999';
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '123456789', username: 'ljaylive' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 403);
  });
  assert.equal(env.pobierzTokeny(), null);
  assert.equal(env.zdarzenia.some((x) => x.key === 'config:broadcaster_id'), false);
});

test('callback odrzuca niezgodność oczekiwanej tożsamości i nie zapisuje tokenów ani konfiguracji', async () => {
  const env = utworzEnv();
  await dodajState(env, { expected_username: 'expectedowner' });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '123456789', username: 'differentowner' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 403);
  });
  assert.equal(env.pobierzTokeny(), null);
  assert.equal(env.zdarzenia.some((x) => x.key?.startsWith('config:')), false);
});

test('callback odrzuca broadcaster ID niezgodny z konfiguracją', async () => {
  const env = utworzEnv();
  await env.SUBS_KV.put('config:broadcaster_id', '999999999');
  env.KICK_BROADCASTER_ID = '999999999';
  await dodajState(env);
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '123456789', username: 'testowner' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 403);
  });
  assert.equal(env.pobierzTokeny(), null);
  assert.equal(env.zdarzenia.some((x) => x.key === 'config:broadcaster_username'), false);
});

test('callback mapuje błąd token endpointu na 502 i zwalnia rezerwację state', async () => {
  const env = utworzEnv();
  await dodajState(env);
  await zMockowanymFetch(async () => odpowiedzKick({ error: 'invalid_grant' }, 400), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 502);
  });
  assert.equal(env.pobierzTokeny(), null);
  assert.equal(env.zdarzenia.some((x) => x.operacja === 'zapisz-tokeny'), false);
  assert.ok(env.wpisy.has(state), 'state powinien być możliwy do ponowienia po błędzie wymiany');
  assert.equal(env.wpisy.get(state).rezerwacja, null, 'rezerwacja state musi zostać zwolniona');
});

test('callback nie zapisuje niekompletnej odpowiedzi token endpointu', async () => {
  const env = utworzEnv();
  await dodajState(env);
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '123456789', username: 'testowner' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 500);
  });
  assert.equal(env.pobierzTokeny(), null);
  assert.equal(env.zdarzenia.some((x) => x.key?.startsWith('config:')), false);
});

test('callback nie zapisuje konfiguracji po przerwaniu po wymianie kodu, przed potwierdzeniem tożsamości', async () => {
  const env = utworzEnv();
  await dodajState(env);
  await zMockowanymFetch(async (url) => {
    if (String(url).includes('/oauth/token')) {
      return odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
    }
    throw new Error('timeout');
  }, async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 500);
  });
  assert.equal(env.pobierzTokeny(), null);
  assert.equal(env.zdarzenia.some((x) => x.key?.startsWith('config:')), false);
});

test('callback nie zapisuje konfiguracji ani tokenów po awarii Durable Object', async () => {
  const env = utworzEnv({ awariaZapisu: true });
  await dodajState(env);
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '123456789', username: 'testowner' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 500);
    const body = await response.text();
    assert.match(body, /nie udało się potwierdzić trwałego zapisu tokenów/i);
    assert.doesNotMatch(body, /Tokeny pozostają w Durable Object/i);
  });
  assert.equal(env.pobierzTokeny(), null);
  assert.equal(env.zdarzenia.some((x) => x.key?.startsWith('config:')), false);
});

test('callback akceptuje wyłącznie GET', async () => {
  const env = utworzEnv();
  const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`, 'POST'), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('Allow'), 'GET');
  assert.equal(env.zdarzenia.length, 0);
});
test('callback OAuth widza zapisuje powiązanie przez D1', async () => {
  const env = utworzEnv();
  await wlaczD1(env);
  await dodajState(env, { owner: false, discord_id: '123456789012345678' });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'LinkedD1User' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Połączono konto Kick @linkedd1user/);
  });
  const batch = env.d1Operacje.find(x => x.typ === 'batch');
  assert.ok(batch);
  assert.match(batch.polecenia[0].sql, /INSERT INTO role_grants/);
  assert.match(batch.polecenia[1].sql, /DELETE FROM account_links/);
  assert.match(batch.polecenia[2].sql, /INSERT INTO account_links/);
  assert.deepEqual(batch.polecenia[2].args.slice(0, 4), [
    '123456789', '123456789012345678', '987654321', 'linkedd1user',
  ]);
});

test('callback OAuth D1 mapuje konflikt unikalnego Kick User ID na HTTP 409', async () => {
  const env = utworzEnv();
  await wlaczD1(env, { uniqueConflict: true });
  await dodajState(env, { owner: false, discord_id: '123456789012345678' });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'AlreadyLinked' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${state}`), env);
    assert.equal(response.status, 409);
  });
  assert.ok(env.d1Operacje.some(x => x.typ === 'batch'));
});


test('callback KV zapisuje indeks po stabilnym Kick ID i blokuje duplikat mimo zmiany nicku', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  const firstState = 'StateToken_123456789012346';
  const secondState = 'StateToken_123456789012347';
  await dodajState(env, { owner: false, discord_id: '123456789012345678', stateToken: firstState });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'FirstNick' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${firstState}`), env);
    assert.equal(response.status, 200);
  });

  assert.equal(JSON.parse(env.kv.get('link:kick-id:987654321')).discord_id, '123456789012345678');
  assert.equal(JSON.parse(env.kv.get('link:kick:firstnick')).kick_user_id, '987654321');

  await dodajState(env, { owner: false, discord_id: '123456789012345679', stateToken: secondState });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'RenamedNick' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${secondState}`), env);
    assert.equal(response.status, 409);
  });
  assert.equal(env.kv.has('link:discord:123456789012345679'), false);
  assert.equal(env.kv.has('link:kick-id:987654321'), true);
});

test('callback KV przy relinkowaniu usuwa poprzednie indeksy nicku i Kick ID', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  const discordId = '123456789012345678';
  env.kv.set(`link:discord:${discordId}`, JSON.stringify({
    discord_id: discordId, username: 'OldNick', kick_user_id: '111222333',
  }));
  env.kv.set('link:kick:oldnick', JSON.stringify({
    discord_id: discordId, username: 'OldNick', kick_user_id: '111222333',
  }));
  env.kv.set('link:kick-id:111222333', JSON.stringify({
    discord_id: discordId, username: 'OldNick', kick_user_id: '111222333',
  }));
  const stateToken = 'StateToken_123456789012348';
  await dodajState(env, { owner: false, discord_id: discordId, stateToken });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'NewNick' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${stateToken}`), env);
    assert.equal(response.status, 200);
  });
  assert.equal(env.kv.has('link:kick:oldnick'), false);
  assert.equal(env.kv.has('link:kick-id:111222333'), false);
  assert.equal(JSON.parse(env.kv.get('link:kick-id:987654321')).discord_id, discordId);
  assert.equal(JSON.parse(env.kv.get(`link:discord:${discordId}`)).kick_user_id, '987654321');
});

test('callback KV aktualizuje nick subskrypcji po ponownym OAuth tego samego Kick ID', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  const discordId = '123456789012345678';
  const kickId = '111222333';
  const expiry = new Date(Date.now() + 45 * 86_400_000).toISOString();
  const linked = { discord_id: discordId, username: 'OldNick', kick_user_id: kickId };
  env.kv.set(`link:discord:${discordId}`, JSON.stringify(linked));
  env.kv.set('link:kick:oldnick', JSON.stringify(linked));
  env.kv.set(`link:kick-id:${kickId}`, JSON.stringify(linked));
  const subscription = {
    user_id: kickId, username: 'OldNick', expires_at: expiry,
    source: 'channel.subscription.renewal', updated_at: new Date().toISOString(),
  };
  env.kv.set('sub:oldnick', JSON.stringify(subscription));
  env.kv.set(`sub:user_id:${kickId}`, JSON.stringify(subscription));

  const stateToken = 'StateToken_123456789012354';
  await dodajState(env, { owner: false, discord_id: discordId, stateToken });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: kickId, username: 'NewNick' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${stateToken}`), env);
    assert.equal(response.status, 200);
  });

  const byName = JSON.parse(env.kv.get('sub:newnick'));
  const byId = JSON.parse(env.kv.get(`sub:user_id:${kickId}`));
  assert.equal(byName.user_id, kickId);
  assert.equal(byName.username, 'newnick');
  assert.equal(byName.expires_at, expiry);
  assert.equal(byName.source, 'channel.subscription.renewal');
  assert.deepEqual(byId, byName);
  assert.equal(env.kv.has('sub:oldnick'), false);
});

test('callback KV nie zwraca 502, gdy backfill jest chwilowo zablokowany po zapisaniu linku', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  const originalGetByName = env.OAUTH_TOKENS.getByName.bind(env.OAUTH_TOKENS);
  env.OAUTH_TOKENS.getByName = (name) => {
    const store = originalGetByName(name);
    if (name !== 'webhook-123456789') return store;
    return { ...store, async zarezerwujBlokade() { return null; } };
  };
  const discordId = '123456789012345678';
  const stateToken = 'StateToken_123456789012355';
  await dodajState(env, { owner: false, discord_id: discordId, stateToken });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'BackfillBusyUser' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${stateToken}`), env);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /aktualizacja danych subskrypcji jest opóźniona/);
  });
  assert.equal(JSON.parse(env.kv.get(`link:discord:${discordId}`)).kick_user_id, '987654321');
  assert.equal(JSON.parse(env.kv.get('link:kick-id:987654321')).discord_id, discordId);
});

test('callback KV zachowawczo blokuje kolizję nicku z legacy rekordem bez Kick ID', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  env.kv.set('link:discord:123456789012345679', JSON.stringify({
    discord_id: '123456789012345679', username: 'LegacyName',
  }));
  env.kv.set('link:kick:legacyname', JSON.stringify({
    discord_id: '123456789012345679', username: 'LegacyName',
  }));
  const stateToken = 'StateToken_123456789012349';
  await dodajState(env, { owner: false, discord_id: '123456789012345678', stateToken });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'LegacyName' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${stateToken}`), env);
    assert.equal(response.status, 409);
  });
});


test('callback KV usuwa osierocony indeks nicku zamiast blokować nowe powiązanie', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  env.kv.set('link:kick:staleusername', JSON.stringify({
    discord_id: '123456789012345679',
    username: 'StaleUsername',
    kick_user_id: '111222333',
  }));
  const stateToken = 'StateToken_123456789012353';
  await dodajState(env, { owner: false, discord_id: '123456789012345678', stateToken });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'StaleUsername' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${stateToken}`), env);
    assert.equal(response.status, 200);
  });
  assert.equal(JSON.parse(env.kv.get('link:kick:staleusername')).discord_id, '123456789012345678');
  assert.equal(JSON.parse(env.kv.get('link:kick-id:987654321')).discord_id, '123456789012345678');
});

test('callback KV odbudowuje indeks Kick ID ze starszych powiązań przed relinkowaniem', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  env.kv.set('link:discord:123456789012345678', JSON.stringify({
    discord_id: '123456789012345678',
    username: 'OldNick',
    kick_user_id: '987654321',
  }));
  env.kv.set('link:kick:oldnick', JSON.stringify({
    discord_id: '123456789012345678',
    username: 'OldNick',
    kick_user_id: '987654321',
  }));
  const stateToken = 'StateToken_123456789012350';
  await dodajState(env, {
    owner: false, discord_id: '123456789012345679', stateToken,
  });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'NewNick' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${stateToken}`), env);
    assert.equal(response.status, 409);
  });
  assert.equal(env.kv.get('link:index-ready:123456789'), '1');
  assert.equal(JSON.parse(env.kv.get('link:kick-id:987654321')).discord_id, '123456789012345678');
  assert.equal(env.kv.has('link:discord:123456789012345679'), false);
});


test('przerwana odbudowa indeksu KV może być bezpiecznie ponowiona bez ustawienia markera', async () => {
  const env = utworzEnv();
  env.kv.set('config:broadcaster_id', '123456789');
  const existingDiscordId = '123456789012345678';
  env.kv.set(`link:discord:${existingDiscordId}`, JSON.stringify({
    discord_id: existingDiscordId, username: 'OldNick', kick_user_id: '987654321',
  }));
  const originalPut = env.SUBS_KV.put.bind(env.SUBS_KV);
  let failOnce = true;
  env.SUBS_KV.put = async (key, value) => {
    if (key === 'link:kick-id:987654321' && failOnce) {
      failOnce = false;
      throw new Error('simulated KV write failure');
    }
    return originalPut(key, value);
  };

  const firstState = 'StateToken_123456789012351';
  await dodajState(env, {
    owner: false, discord_id: '123456789012345679', stateToken: firstState,
  });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'NewNick' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${firstState}`), env);
    assert.equal(response.status, 502);
  });

  assert.equal(env.kv.has('link:index-ready:123456789'), false);
  assert.equal(env.kv.has('link:kick-id:987654321'), false);

  const retryState = 'StateToken_123456789012352';
  await dodajState(env, {
    owner: false, discord_id: '123456789012345679', stateToken: retryState,
  });
  await zMockowanymFetch(async (url) => String(url).includes('/oauth/token')
    ? odpowiedzKick({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    : odpowiedzKick({ data: [{ user_id: '987654321', username: 'NewNick' }] }), async () => {
    const response = await worker.fetch(request(`/callback?code=${code}&state=${retryState}`), env);
    assert.equal(response.status, 409);
  });

  assert.equal(env.kv.get('link:index-ready:123456789'), '1');
  assert.equal(JSON.parse(env.kv.get('link:kick-id:987654321')).discord_id, existingDiscordId);
  assert.equal(env.kv.has('link:discord:123456789012345679'), false);
});
