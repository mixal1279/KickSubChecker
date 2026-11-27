import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';

const broadcasterId = '123456789';
const discordId = '123456789012345678';
const kickUserId = '987654321';
const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
const linkedAt = new Date('2026-11-20T12:34:56.000Z').toISOString();

function utworzEnv(backend) {
  const link = {
    discord_id: discordId,
    username: 'ParityUser',
    kick_user_id: kickUserId,
    linked_at: linkedAt,
  };
  const subscription = {
    user_id: kickUserId,
    username: 'ParityUser',
    expires_at: expiresAt,
    source: 'channel.subscription.renewal',
  };
  const kv = new Map([
    ['config:broadcaster_id', broadcasterId],
    ['config:broadcaster_username', 'testchannel'],
    [`sub:user_id:${kickUserId}`, JSON.stringify(subscription)],
    ['sub:parityuser', JSON.stringify(subscription)],
    [`link:discord:${discordId}`, JSON.stringify(link)],
    [`link:kick:parityuser`, JSON.stringify(link)],
  ]);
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
      async list({ prefix }) {
        return {
          keys: [...kv.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })),
          list_complete: true,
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
                return {
                  success: true,
                  results: [{
                    discord_user_id: discordId,
                    kick_user_id: kickUserId,
                    kick_username: link.username,
                  }],
                };
              },
              async run() { return { success: true, meta: { changes: 1 } }; },
            };
          },
        };
      },
      async batch() { return []; },
    };
  }
  return env;
}

async function getJson(backend, path) {
  const env = utworzEnv(backend);
  const response = await worker.fetch(new Request(`https://worker.test${path}`, {
    headers: { Authorization: 'Bearer contract-test-secret' },
  }), env);
  return { status: response.status, body: await response.json() };
}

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
