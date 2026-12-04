import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';

const broadcasterId = '123456789';
const discordId = '123456789012345678';
const kickUserId = '987654321';
const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
const linkedAt = new Date('2026-11-20T12:34:56.000Z').toISOString();

function utworzEnv(backend, { linkCount = 1, mutateD1AfterFirstPage = false, legacyNick = false, subscriptionExpiresAt = expiresAt } = {}) {
  const link = {
    discord_id: discordId,
    username: 'ParityUser',
    kick_user_id: kickUserId,
    linked_at: linkedAt,
  };
  const links = linkCount === 1 ? [{
    discord_user_id: discordId,
    kick_user_id: kickUserId,
    kick_username: link.username,
    linked_at: link.linked_at,
  }] : Array.from({ length: linkCount }, (_, i) => ({
    discord_user_id: String(20_000_000_000_000_000n + BigInt(i)),
    kick_user_id: String(30_000_000_000_000_000n + BigInt(i)),
    kick_username: `ParityUser${i}`,
    linked_at: link.linked_at,
  }));
  const subscription = {
    user_id: kickUserId,
    username: 'ParityUser',
    expires_at: subscriptionExpiresAt,
    source: 'channel.subscription.renewal',
  };
  const kv = new Map([
    ['config:broadcaster_id', broadcasterId],
    ['config:broadcaster_username', 'testchannel'],
    [`sub:user_id:${kickUserId}`, JSON.stringify(subscription)],
    ['sub:parityuser', JSON.stringify(subscription)],
    [`link:kick:parityuser`, JSON.stringify(link)],
  ]);
  for (const item of links) {
    const record = {
      discord_id: item.discord_user_id,
      username: item.kick_username,
      kick_user_id: item.kick_user_id,
      linked_at: item.linked_at,
    };
    kv.set(`link:discord:${item.discord_user_id}`, JSON.stringify(record));
  }
  if (legacyNick) {
    kv.set('sub:oldparityuser', JSON.stringify({
      ...subscription, username: 'OldParityUser',
    }));
  }
  const env = {
    BOT_API_SECRET: 'contract-test-secret',
    KICK_BROADCASTER_ID: broadcasterId,
    SUBS_KV: {
      async get(key, type) {
        const value = kv.get(key) ?? null;
        if (type === 'json' && typeof value === 'string') {
          try { return JSON.parse(value); } catch { return null; }
        }
        return value;
      },
      async put(key, value) { kv.set(key, value); },
      async delete(key) { kv.delete(key); },
      async list({ prefix, cursor, limit = 1000 }) {
        const keys = [...kv.keys()].filter(key => key.startsWith(prefix)).sort();
        const offset = cursor ? Number(cursor) : 0;
        const page = keys.slice(offset, offset + limit);
        const nextOffset = offset + page.length;
        return {
          keys: page.map(name => ({ name })),
          list_complete: nextOffset >= keys.length,
          cursor: nextOffset >= keys.length ? undefined : String(nextOffset),
        };
      },
    },
    OAUTH_TOKENS: {
      getByName(name) {
        if (name === 'cutover-registry') {
          return {
            async pobierzGlobalnyStanCutoveru() {
              return backend === 'd1' ? { broadcaster_id: broadcasterId, backend: 'd1' } : null;
            },
            async oznaczGlobalnyCutoverD1() { return true; },
          };
        }
        if (name === `cutover-${broadcasterId}`) {
          return {
            async pobierzStanCutoveru() { return backend === 'd1' ? 'd1' : null; },
            async oznaczCutoverD1() { return true; },
          };
        }
        throw new Error(`Unexpected Durable Object: ${name}`);
      },
    },
  };

  let d1AllCalls = 0;
  if (backend === 'd1') {
    env.D1_ENABLED = 'true';
    env.DB = {
      prepare(sql) {
        return {
          sql,
          bind(...args) {
            return {
              sql, args,
              async first() {
                if (sql.includes('FROM subscriptions')) {
                  if (args[1] !== kickUserId && String(args[1]).toLowerCase() !== subscription.username.toLowerCase()) return null;
                  return {
                    kick_username: subscription.username,
                    expires_at_ms: Date.parse(subscription.expires_at),
                    source: subscription.source,
                  };
                }
                if (sql.includes('FROM account_links')) {
                  return {
                    discord_user_id: discordId,
                    kick_user_id: kickUserId,
                    kick_username: link.username,
                    linked_at_ms: Date.parse(link.linked_at),
                  };
                }
                return null;
              },
              async all() {
                if (sql.includes('FROM guild_configs')) {
                  return { success: true, results: [{ guild_id: '12345678901234567', subscriber_role_id: '44556677889900112' }] };
                }
                const after = String(args[1] || '');
                const limit = Number(args[2] || 1000);
                const page = links
                  .filter(item => item.discord_user_id > after)
                  .sort((a, b) => a.discord_user_id.localeCompare(b.discord_user_id))
                  .slice(0, limit);
                if (mutateD1AfterFirstPage && d1AllCalls++ === 0) {
                  links.unshift({
                    discord_user_id: '10000000000000000',
                    kick_user_id: '40000000000000000',
                    kick_username: 'InsertedDuringPagination',
                    linked_at: link.linked_at,
                  });
                }
                return { success: true, results: page };
              },
              async run() { return { success: true, meta: { changes: 1 } }; },
            };
          },
        };
      },
      async batch(statements) { return statements.map(() => ({ success: true, meta: { changes: 1 } })); },
    };
  }
  return env;
}

async function getJson(backend, path, options = {}) {
  const env = utworzEnv(backend, options);
  const response = await worker.fetch(new Request(`https://worker.test${path}`, {
    headers: { Authorization: 'Bearer contract-test-secret' },
  }), env);
  return { status: response.status, body: await response.json() };
}

async function getAllLinks(backend, options = {}) {
  const env = utworzEnv(backend, options);
  const links = [];
  let cursor = null;
  let status = null;
  let pages = 0;
  do {
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    const response = await worker.fetch(new Request(`https://worker.test/api/links?${params}`, {
      headers: { Authorization: 'Bearer contract-test-secret' },
    }), env);
    status = response.status;
    const body = await response.json();
    if (status !== 200 || !Array.isArray(body.links)) return { status, body, pages };
    links.push(...body.links);
    cursor = body.next_cursor || null;
    pages++;
    if (pages > 20) throw new Error('Paginacja /api/links nie zakończyła się.');
    if (cursor && body.links.length === 0) throw new Error('Paginacja zwróciła kursor bez rekordów.');
  } while (cursor);
  return { status, body: { links }, pages };
}

test('endpointy ledgeru wymagają Bearer secret, D1 i poprawnych metod oraz payloadów', async () => {
  const env = utworzEnv('d1');
  const unauthorized = await worker.fetch(new Request('https://worker.test/api/role-grants/claim', {
    method: 'POST',
  }), env);
  assert.equal(unauthorized.status, 401);

  const claimGet = await worker.fetch(new Request('https://worker.test/api/role-grants/claim', {
    headers: { Authorization: 'Bearer contract-test-secret' },
  }), env);
  assert.equal(claimGet.status, 405);

  const claim = await worker.fetch(new Request('https://worker.test/api/role-grants/claim', {
    method: 'POST', headers: { Authorization: 'Bearer contract-test-secret' },
  }), env);
  assert.equal(claim.status, 200);
  assert.deepEqual(await claim.json(), { job: null });

  const ensure = await worker.fetch(new Request('https://worker.test/api/role-grants/ensure', {
    method: 'POST',
    headers: { Authorization: 'Bearer contract-test-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: discordId, kick_user_id: kickUserId }),
  }), env);
  assert.equal(ensure.status, 200);
  assert.equal((await ensure.json()).created, false);

  const invalidEnsure = await worker.fetch(new Request('https://worker.test/api/role-grants/ensure', {
    method: 'POST',
    headers: { Authorization: 'Bearer contract-test-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: 'not-a-snowflake', kick_user_id: kickUserId }),
  }), env);
  assert.equal(invalidEnsure.status, 400);

  const prepare = await worker.fetch(new Request('https://worker.test/api/role-grants/prepare', {
    method: 'POST', headers: { Authorization: 'Bearer contract-test-secret' },
  }), env);
  assert.equal(prepare.status, 200);
  assert.equal((await prepare.json()).success, true);

  const staleCompletion = await worker.fetch(new Request(
    'https://worker.test/api/role-grants/123e4567-e89b-12d3-a456-426614174000/complete',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer contract-test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lease_token: '223e4567-e89b-12d3-a456-426614174000',
        action: 'granted',
      }),
    },
  ), env);
  assert.equal(staleCompletion.status, 409);

  const selfUnlink = await worker.fetch(new Request('https://worker.test/api/link/unlink', {
    method: 'POST',
    headers: { Authorization: 'Bearer contract-test-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: discordId, actor_id: discordId }),
  }), env);
  assert.equal(selfUnlink.status, 200);
  assert.deepEqual(await selfUnlink.json(), { success: true, role_revocation_scheduled: true });

  const otherUnlink = await worker.fetch(new Request('https://worker.test/api/link/unlink', {
    method: 'POST',
    headers: { Authorization: 'Bearer contract-test-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({ discord_id: discordId, actor_id: '223456789012345678' }),
  }), env);
  assert.equal(otherUnlink.status, 403);

  const roleConfig = await worker.fetch(new Request('https://worker.test/api/role-config', {
    method: 'POST',
    headers: { Authorization: 'Bearer contract-test-secret', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guild_id: '12345678901234567',
      role_id: '44556677889900112',
      actor_id: discordId,
    }),
  }), env);
  assert.equal(roleConfig.status, 200);
  assert.deepEqual(await roleConfig.json(), { success: true });
});

test('kontrakt /api/check jest zgodny między KV i D1', async () => {
  const kv = await getJson('kv', `/api/check?user_id=${kickUserId}&username=ParityUser`);
  const d1 = await getJson('d1', `/api/check?user_id=${kickUserId}&username=ParityUser`);
  assert.equal(kv.status, 200);
  assert.deepEqual(d1, kv);
  assert.deepEqual(kv.body, {
    username: 'ParityUser',
    known: true,
    status: 'active',
    subscribed: true,
    expires_at: expiresAt,
  });
});

test('kontrakt /api/check dla braku danych zwraca unknown w obu backendach', async () => {
  const kv = await getJson('kv', '/api/check?user_id=111222333');
  const d1 = await getJson('d1', '/api/check?user_id=111222333');
  assert.equal(kv.status, 200);
  assert.deepEqual(d1, kv);
  assert.equal(kv.body.status, 'unknown');
  assert.equal(kv.body.subscribed, null);
  assert.equal(kv.body.expires_at, null);
});

test('kontrakt /api/link zachowuje pola i format daty', async () => {
  const kv = await getJson('kv', `/api/link?discord_id=${discordId}`);
  const d1 = await getJson('d1', `/api/link?discord_id=${discordId}`);
  assert.equal(kv.status, 200);
  assert.deepEqual(d1, kv);
  assert.deepEqual(kv.body, {
    username: 'ParityUser',
    kick_user_id: kickUserId,
    linked_at: linkedAt,
  });
});

test('kontrakt /api/links zachowuje strukturę listy powiązań', async () => {
  const kv = await getJson('kv', '/api/links');
  const d1 = await getJson('d1', '/api/links');
  assert.equal(kv.status, 200);
  assert.deepEqual(d1, kv);
  assert.deepEqual(kv.body.links, [{
    discord_id: discordId,
    username: 'ParityUser',
    kick_user_id: kickUserId,
  }]);
});
test('paginacja /api/links D1 nie duplikuje rekordów przy wstawieniu przed kursorem', async () => {
  const kv = await getAllLinks('kv', { linkCount: 1001 });
  const d1 = await getAllLinks('d1', {
    linkCount: 1001, mutateD1AfterFirstPage: true,
  });
  assert.equal(kv.status, 200);
  assert.equal(d1.status, 200);
  assert.equal(kv.body.links.length, 1001);
  assert.equal(d1.body.links.length, 1001);
  assert.ok(kv.pages > 1);
  assert.ok(d1.pages > 1);
  assert.equal(new Set(d1.body.links.map(item => item.discord_id)).size, 1001);
  assert.equal(d1.body.links.some(item => item.username === 'InsertedDuringPagination'), false);
});
test('status inactive i expires_at zachowują zgodność dla wygasłej subskrypcji', async () => {
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  const kv = await getJson('kv', `/api/check?user_id=${kickUserId}&username=ParityUser`, {
    subscriptionExpiresAt: expiredAt,
  });
  const d1 = await getJson('d1', `/api/check?user_id=${kickUserId}&username=ParityUser`, {
    subscriptionExpiresAt: expiredAt,
  });
  assert.equal(kv.status, 200);
  assert.deepEqual(d1, kv);
  assert.equal(kv.body.status, 'inactive');
  assert.equal(kv.body.subscribed, false);
  assert.equal(kv.body.expires_at, expiredAt);
});

test('zmiana nicku bez Kick User ID nie ujawnia historycznej subskrypcji', async () => {
  const kv = await getJson('kv', '/api/check?username=OldParityUser', { legacyNick: true });
  const d1 = await getJson('d1', '/api/check?username=OldParityUser', { legacyNick: true });
  assert.equal(kv.status, 200);
  assert.equal(d1.status, 200);
  assert.deepEqual(kv.body, d1.body);
  assert.equal(kv.body.status, 'unknown');
  assert.equal(kv.body.subscribed, null);
  assert.equal(kv.body.expires_at, null);
});
