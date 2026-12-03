import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { fetchKickPublicKey } from '../index.js';

const cryptoApi = globalThis.crypto;
const klucz = await cryptoApi.subtle.generateKey({
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}, true, ['sign', 'verify']);
const spki = new Uint8Array(await cryptoApi.subtle.exportKey('spki', klucz.publicKey));
const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;

const broadcasterId = '123456789';
const subscriptionId = '01JABCDEF0123456789ABCDE01';
const identyfikatory = {
  'channel.subscription.new': subscriptionId,
  'channel.subscription.renewal': '01JABCDEF0123456789ABCDE02',
  'channel.subscription.gifts': '01JABCDEF0123456789ABCDE03',
};

async function sprawdzDuplikat(env, opcje = {}) {
  const response = await worker.fetch(await utworzZadanie(env, opcje), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'Duplicate event');
}

function utworzEnv({ subscriptionLockBusy = false } = {}) {
  let subscriptionLock = subscriptionLockBusy ? 'held-by-oauth-backfill' : null;
  let publicKeyLock = null;
  const dane = new Map([
    ['kick:public_key', pem],
    ['kick:public_key:refresh_cooldown', '1'],
    ['config:broadcaster_id', broadcasterId],
    ['kick:webhook:subscription_ids', JSON.stringify(identyfikatory)],
  ]);
  const zapisy = [];
  const webhooki = new Map();
  return {
    zapisy,
    KICK_BROADCASTER_ID: broadcasterId,
    OAUTH_TOKENS: {
      getByName(nazwa) {
        if (nazwa === 'kick-public-key') {
          return {
            async zarezerwujBlokade(name, _czasRezerwacji) {
              assert.equal(name, 'public-key');
              if (publicKeyLock) return null;
              publicKeyLock = cryptoApi.randomUUID();
              return publicKeyLock;
            },
            async zwolnijBlokade(name, lockId) {
              if (name !== 'public-key' || publicKeyLock !== lockId) return false;
              publicKeyLock = null;
              return true;
            },
          };
        }
        if (nazwa === `webhook-${broadcasterId}`) {
          return {
            async zarezerwujBlokade(nazwa, _czasRezerwacji) {
              assert.equal(nazwa, 'subscriptions');
              if (subscriptionLock) return null;
              subscriptionLock = cryptoApi.randomUUID();
              return subscriptionLock;
            },
            async odnówBlokade(nazwa, lockId, _czasRezerwacji) {
              return nazwa === 'subscriptions' && subscriptionLock === lockId;
            },
            async zwolnijBlokade(nazwa, lockId) {
              if (nazwa !== 'subscriptions' || subscriptionLock !== lockId) return false;
              subscriptionLock = null;
              return true;
            },
            async przejmijWebhookKV({ eventId, eventType }) {
              const obecny = webhooki.get(eventId);
              if (obecny?.eventType !== undefined && obecny.eventType !== eventType) {
                throw new Error('ID webhooka użyte dla innego typu eventu');
              }
              if (obecny?.status === 'processed') return { status: 'processed' };
              if (obecny?.status === 'processing') return { status: 'processing' };
              const leaseToken = cryptoApi.randomUUID();
              webhooki.set(eventId, { eventType, status: 'processing', leaseToken });
              return { status: 'acquired', leaseToken };
            },
            async odnówWebhookKV({ eventId, leaseToken }) {
              const obecny = webhooki.get(eventId);
              if (!obecny || obecny.status !== 'processing' || obecny.leaseToken !== leaseToken) return false;
              obecny.leaseExpiresAt = Date.now() + 300_000;
              return true;
            },
            async zakonczWebhookKV({ eventId, leaseToken }) {
              const obecny = webhooki.get(eventId);
              if (!obecny || obecny.status !== 'processing' || obecny.leaseToken !== leaseToken) return false;
              obecny.status = 'processed';
              obecny.leaseToken = null;
              return true;
            },
            async oznaczWebhookKVNieudany({ eventId, leaseToken }) {
              const obecny = webhooki.get(eventId);
              if (!obecny || obecny.status !== 'processing' || obecny.leaseToken !== leaseToken) return false;
              obecny.status = 'failed';
              obecny.leaseToken = null;
              return true;
            },
          };
        }
        if (nazwa === 'cutover-registry') {
          return {
            async pobierzGlobalnyStanCutoveru() { return null; },
            async oznaczGlobalnyCutoverD1(id) {
              assert.equal(id, broadcasterId);
              return true;
            },
          };
        }
        assert.equal(nazwa, `cutover-${broadcasterId}`);
        return {
          async pobierzStanCutoveru(id) {
            assert.equal(id, broadcasterId);
            return null;
          },
          async oznaczCutoverD1(id) {
            assert.equal(id, broadcasterId);
            return true;
          },
        };
      },
    },
    SUBS_KV: {
      async get(klucz, typ) {
        const wartosc = dane.get(klucz) ?? null;
        if (typ === 'json' && typeof wartosc === 'string') {
          try { return JSON.parse(wartosc); } catch { return null; }
        }
        return wartosc;
      },
      async put(klucz, wartosc) {
        dane.set(klucz, wartosc);
        zapisy.push({ klucz, wartosc });
      },
      async delete(klucz) {
        dane.delete(klucz);
      },
    },
  };
}

async function utworzZadanie(env, {
  payload = null,
  eventType = 'channel.subscription.new',
  eventVersion = '1',
  eventId = '01TESTEVENT0000000000000001',
  subscription = subscriptionId,
  timestamp = new Date().toISOString(),
  podpisZmieniony = false,
} = {}) {
  const dane = payload || {
    broadcaster: { user_id: broadcasterId, username: 'testchannel' },
    subscriber: { user_id: '987654321', username: 'TestSubscriber' },
    expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
  };
  const body = JSON.stringify(dane);
  const podpisanyTekst = `${eventId}.${timestamp}.${body}`;
  const podpis = new Uint8Array(await cryptoApi.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    klucz.privateKey,
    new TextEncoder().encode(podpisanyTekst),
  ));
  if (podpisZmieniony) podpis[0] ^= 0xff;
  return new Request('https://worker.test/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Kick-Event-Message-Id': eventId,
      'Kick-Event-Message-Timestamp': timestamp,
      'Kick-Event-Signature': Buffer.from(podpis).toString('base64'),
      'Kick-Event-Type': eventType,
      'Kick-Event-Version': eventVersion,
      'Kick-Event-Subscription-Id': subscription,
    },
    body,
  });
}

test('webhook nie zapisuje subskrypcji, gdy backfill OAuth trzyma wspólną blokadę', async () => {
  const env = utworzEnv({ subscriptionLockBusy: true });
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTSUBLOCKBUSY000000000001',
  }), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '5');
  assert.equal(env.zapisy.length, 0);
});

test('odnawia lease KV przed zapisem subskrypcji', async () => {
  const env = utworzEnv();
  let renewals = 0;
  const originalGetByName = env.OAUTH_TOKENS.getByName;
  env.OAUTH_TOKENS.getByName = (name) => {
    const result = originalGetByName(name);
    if (name !== `webhook-${broadcasterId}`) return result;
    const originalRenew = result.odnówWebhookKV;
    result.odnówWebhookKV = async (args) => {
      renewals += 1;
      return originalRenew(args);
    };
    return result;
  };
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTLEASEHEARTBEAT000000001',
  }), env);
  assert.equal(response.status, 200);
  assert.equal(renewals, 1, 'Lease jest weryfikowany przed pierwszym zapisem.');
  assert.ok(env.zapisy.some((entry) => entry.klucz === 'sub:testsubscriber'));
});

test('nie zapisuje subskrypcji po utracie lease KV', async () => {
  const env = utworzEnv();
  const originalGetByName = env.OAUTH_TOKENS.getByName;
  env.OAUTH_TOKENS.getByName = (name) => {
    const result = originalGetByName(name);
    if (name === `webhook-${broadcasterId}`) {
      result.odnówWebhookKV = async () => false;
    }
    return result;
  };
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTLEASELOST000000000000001',
  }), env);
  assert.equal(response.status, 500);
  assert.equal(env.zapisy.length, 0);
});

test('współbieżne odświeżanie klucza publicznego Kick wykonuje tylko jeden fetch', async () => {
  const newKey = await cryptoApi.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  const newSpki = new Uint8Array(await cryptoApi.subtle.exportKey('spki', newKey.publicKey));
  const newPem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(newSpki).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
  const values = new Map([['kick:public_key', pem]]);
  let lock = null;
  let fetches = 0;
  const env = {
    SUBS_KV: {
      async get(key) { return values.get(key) ?? null; },
      async put(key, value) { values.set(key, value); },
      async delete(key) { values.delete(key); },
    },
    OAUTH_TOKENS: {
      getByName(name) {
        assert.equal(name, 'kick-public-key');
        return {
          async zarezerwujBlokade(lockName) {
            assert.equal(lockName, 'public-key');
            if (lock) return null;
            lock = cryptoApi.randomUUID();
            return lock;
          },
          async zwolnijBlokade(lockName, lockId) {
            if (lockName !== 'public-key' || lock !== lockId) return false;
            lock = null;
            return true;
          },
        };
      },
    },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), 'https://api.kick.com/public/v1/public-key');
    fetches++;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return new Response(JSON.stringify({ public_key: newPem }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const [first, second] = await Promise.all([
      fetchKickPublicKey(env, { forceRefresh: true }),
      fetchKickPublicKey(env, { forceRefresh: true }),
    ]);
    assert.equal(first, newPem);
    assert.equal(second, newPem);
    assert.equal(fetches, 1);
    assert.equal(values.get('kick:public_key:refresh_cooldown'), '1');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('webhook bez mapy subskrypcji przechodzi bootstrap tylko dla podpisanego przypiętego kanału', async () => {
  const env = utworzEnv();
  await env.SUBS_KV.delete('kick:webhook:subscription_ids');
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTBOOTSTRAPMAP000000000001',
  }), env);
  assert.equal(response.status, 200);
  assert.ok(await env.SUBS_KV.get('sub:testsubscriber', 'json'));
});

test('KV gift renewuje lease blokowo, a nie dla każdego odbiorcy', async () => {
  const env = utworzEnv();
  let renewals = 0;
  const original = env.OAUTH_TOKENS.getByName;
  env.OAUTH_TOKENS.getByName = (name) => {
    const store = original(name);
    if (name === `webhook-${broadcasterId}`) {
      const renew = store.odnówWebhookKV;
      store.odnówWebhookKV = async (args) => { renewals++; return renew(args); };
    }
    return store;
  };
  const giftees = Array.from({ length: 16 }, (_, index) => ({
    user_id: String(987655000 + index),
    username: `GiftRecipient${index}`,
  }));
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01TESTGIFTHEARTBEAT0000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees,
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
  }), env);
  assert.equal(response.status, 200);
  assert.equal(renewals, 2, 'Jedno odnowienie przed pierwszym zapisem i jedno po 15 odbiorcach.');
});

test('ponowne użycie nicku Kick nie przenosi starego entitlement na nowe ID', async () => {
  const env = utworzEnv();
  const oldExpiry = new Date(Date.now() + 90 * 86400_000).toISOString();
  const newExpiry = new Date(Date.now() + 10 * 86400_000).toISOString();
  const oldRecord = {
    user_id: '987654321', username: 'ReusedNick',
    expires_at: oldExpiry, source: 'channel.subscription.renewal',
    updated_at: new Date().toISOString(),
  };
  await env.SUBS_KV.put('sub:reusednick', JSON.stringify(oldRecord));
  await env.SUBS_KV.put('sub:user_id:987654321', JSON.stringify(oldRecord));
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTNICKREUSE00000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654322', username: 'ReusedNick' },
      expires_at: newExpiry,
    },
  }), env);
  assert.equal(response.status, 200);
  const oldAfter = await env.SUBS_KV.get('sub:reusednick', 'json');
  const oldIndex = await env.SUBS_KV.get('sub:user_id:987654321', 'json');
  const newIndex = await env.SUBS_KV.get('sub:user_id:987654322', 'json');
  assert.equal(oldAfter.user_id, '987654321');
  assert.equal(oldAfter.expires_at, oldExpiry);
  assert.equal(oldIndex.expires_at, oldExpiry);
  assert.equal(newIndex.user_id, '987654322');
  assert.equal(newIndex.expires_at, newExpiry);
});

test('webhook bez ID nie przedłuża rekordu przypisanego do stabilnego Kick ID', async () => {
  const env = utworzEnv();
  const oldExpiry = new Date(Date.now() + 20 * 86400_000).toISOString();
  const newerExpiry = new Date(Date.now() + 80 * 86400_000).toISOString();
  const oldRecord = {
    user_id: '987654321', username: 'NoIdNick',
    expires_at: oldExpiry, source: 'channel.subscription.new',
    updated_at: new Date().toISOString(),
  };
  await env.SUBS_KV.put('sub:noidnick', JSON.stringify(oldRecord));
  await env.SUBS_KV.put('sub:user_id:987654321', JSON.stringify(oldRecord));
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTNOIDEXTEND00000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: null, username: 'NoIdNick' },
      expires_at: newerExpiry,
    },
  }), env);
  assert.equal(response.status, 200);
  assert.equal((await env.SUBS_KV.get('sub:noidnick', 'json')).expires_at, oldExpiry);
  assert.equal((await env.SUBS_KV.get('sub:user_id:987654321', 'json')).expires_at, oldExpiry);
});

test('przetwarza poprawnie podpisany event dla zarejestrowanej subskrypcji kanału', async () => {
  const env = utworzEnv();
  const request = await utworzZadanie(env);
  const response = await worker.fetch(request, env);
  assert.equal(response.status, 200);
  const zapis = env.zapisy.find((x) => x.klucz === 'sub:testsubscriber');
  assert.ok(zapis);
  assert.equal(JSON.parse(zapis.wartosc).user_id, '987654321');
  await sprawdzDuplikat(env);
});


test('przetwarza nowe zdarzenie subskrypcji i zapisuje dane subskrybenta', async () => {
  const env = utworzEnv();
  const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.new',
    subscription: identyfikatory['channel.subscription.new'],
    eventId: '01TESTEVENT0000000000000011',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654321', username: 'NewSubscriber' },
      expires_at: expiresAt,
    },
  }), env);

  assert.equal(response.status, 200);
  const zapis = await env.SUBS_KV.get('sub:newsubscriber', 'json');
  const indeks = await env.SUBS_KV.get('sub:user_id:987654321', 'json');
  assert.equal(zapis.user_id, '987654321');
  assert.equal(zapis.username, 'NewSubscriber');
  assert.equal(zapis.expires_at, expiresAt);
  assert.equal(zapis.source, 'channel.subscription.new');
  assert.deepEqual(indeks, zapis);
  await sprawdzDuplikat(env, { eventId: '01TESTEVENT0000000000000011' });
});

test('przetwarza odnowienie i aktualizuje termin oraz źródło subskrypcji', async () => {
  const env = utworzEnv();
  const firstExpiry = new Date(Date.now() + 10 * 86400_000).toISOString();
  const renewedExpiry = new Date(Date.now() + 40 * 86400_000).toISOString();

  const first = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.new',
    subscription: identyfikatory['channel.subscription.new'],
    eventId: '01TESTEVENT0000000000000012',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654322', username: 'RenewingSubscriber' },
      expires_at: firstExpiry,
    },
  }), env);
  const renewal = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.renewal',
    subscription: identyfikatory['channel.subscription.renewal'],
    eventId: '01TESTEVENT0000000000000013',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654322', username: 'RenewingSubscriber' },
      expires_at: renewedExpiry,
    },
  }), env);

  assert.equal(first.status, 200);
  assert.equal(renewal.status, 200);
  const zapis = await env.SUBS_KV.get('sub:renewingsubscriber', 'json');
  const indeks = await env.SUBS_KV.get('sub:user_id:987654322', 'json');
  assert.equal(zapis.expires_at, renewedExpiry);
  assert.equal(zapis.source, 'channel.subscription.renewal');
  assert.equal(indeks.expires_at, renewedExpiry);
  assert.equal(indeks.source, 'channel.subscription.renewal');
  await sprawdzDuplikat(env, { eventId: '01TESTEVENT0000000000000013', eventType: 'channel.subscription.renewal', subscription: identyfikatory['channel.subscription.renewal'], payload: { broadcaster: { user_id: broadcasterId, username: 'testchannel' }, subscriber: { user_id: '987654322', username: 'RenewingSubscriber' }, expires_at: renewedExpiry } });
});

test('przetwarza gifty i zapisuje każdego poprawnego odbiorcę', async () => {
  const env = utworzEnv();
  const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01TESTEVENT0000000000000014',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees: [
        { user_id: '987654323', username: 'GiftRecipientOne' },
        { user_id: '987654324', username: 'GiftRecipientTwo' },
      ],
      expires_at: expiresAt,
    },
  }), env);

  assert.equal(response.status, 200);
  for (const [username, userId] of [
    ['GiftRecipientOne', '987654323'],
    ['GiftRecipientTwo', '987654324'],
  ]) {
    const zapis = await env.SUBS_KV.get(`sub:${username.toLowerCase()}`, 'json');
    const indeks = await env.SUBS_KV.get(`sub:user_id:${userId}`, 'json');
    assert.equal(zapis.user_id, userId);
    assert.equal(zapis.username, username);
    assert.equal(zapis.expires_at, expiresAt);
    assert.equal(zapis.source, 'channel.subscription.gifts');
    assert.deepEqual(indeks, zapis);
  }
  await sprawdzDuplikat(env, { eventId: '01TESTEVENT0000000000000014', eventType: 'channel.subscription.gifts', subscription: identyfikatory['channel.subscription.gifts'], payload: { broadcaster: { user_id: broadcasterId, username: 'testchannel' }, giftees: [{ user_id: '987654323', username: 'GiftRecipientOne' }, { user_id: '987654324', username: 'GiftRecipientTwo' }], expires_at: expiresAt } });
});

test('odrzuca poprawnie podpisany event z innego kanału', async () => {
  const env = utworzEnv();
  const payload = {
    broadcaster: { user_id: '987654321' },
    subscriber: { user_id: '111', username: 'WrongChannelUser' },
    expires_at: new Date(Date.now() + 86400_000).toISOString(),
  };
  const response = await worker.fetch(await utworzZadanie(env, { payload }), env);
  assert.equal(response.status, 403);
  assert.equal(env.zapisy.length, 0);
});

test('odrzuca event z nieznanym ID subskrypcji webhooka', async () => {
  const env = utworzEnv();
  const response = await worker.fetch(await utworzZadanie(env, { subscription: '01JABCDEF0123456789ABCDE99' }), env);
  assert.equal(response.status, 403);
  assert.equal(env.zapisy.length, 0);
});

test('odrzuca nieobsługiwaną wersję eventu mimo poprawnego podpisu', async () => {
  const env = utworzEnv();
  const response = await worker.fetch(await utworzZadanie(env, { eventVersion: '2' }), env);
  assert.equal(response.status, 400);
  assert.equal(env.zapisy.length, 0);
});

test('odrzuca zmieniony podpis i stary timestamp', async () => {
  const env = utworzEnv();
  const zlyPodpis = await worker.fetch(await utworzZadanie(env, { podpisZmieniony: true }), env);
  assert.equal(zlyPodpis.status, 401);

  const staryCzas = new Date(Date.now() - 6 * 60_000).toISOString();
  const staryEvent = await worker.fetch(await utworzZadanie(env, { timestamp: staryCzas }), env);
  assert.equal(staryEvent.status, 401);
  assert.equal(env.zapisy.filter(({ klucz }) => klucz.startsWith('sub:')).length, 0);
});

test('duplikat eventu jest potwierdzany bez ponownego zapisu', async () => {
  const env = utworzEnv();
  const pierwsze = await worker.fetch(await utworzZadanie(env), env);
  const liczbaZapisow = env.zapisy.length;
  const drugie = await worker.fetch(await utworzZadanie(env), env);
  assert.equal(pierwsze.status, 200);
  assert.equal(drugie.status, 200);
  assert.equal(await drugie.text(), 'Duplicate event');
  assert.equal(env.zapisy.length, liczbaZapisow);
});

test('równoległa dostawa tego samego eventu KV nie wykonuje podwójnego zapisu', async () => {
  const env = utworzEnv();
  const originalGet = env.SUBS_KV.get.bind(env.SUBS_KV);
  let odblokujZapis;
  let sygnalZapisu;
  const blokadaZapisu = new Promise((resolve) => { odblokujZapis = resolve; });
  const zapisRozpoczety = new Promise((resolve) => { sygnalZapisu = resolve; });
  let zatrzymano = false;
  env.SUBS_KV.get = async (key, typ) => {
    if (key === 'sub:testsubscriber' && !zatrzymano) {
      zatrzymano = true;
      sygnalZapisu();
      await blokadaZapisu;
    }
    return originalGet(key, typ);
  };

  const pierwszeZadanie = worker.fetch(
    await utworzZadanie(env, { eventId: '01TESTEVENT0000000000000091' }),
    env,
  );
  await zapisRozpoczety;
  const drugie = await worker.fetch(
    await utworzZadanie(env, { eventId: '01TESTEVENT0000000000000091' }),
    env,
  );
  assert.equal(drugie.status, 503);
  odblokujZapis();
  const pierwsze = await pierwszeZadanie;
  assert.equal(pierwsze.status, 200);
  await sprawdzDuplikat(env, { eventId: '01TESTEVENT0000000000000091' });
  assert.equal(env.zapisy.filter((x) => x.klucz === 'sub:testsubscriber').length, 1);
});

test('starszy webhook nie cofa indeksu subskrypcji po Kick user ID', async () => {
  const env = utworzEnv();
  const nowszeWygasniecie = new Date(Date.now() + 30 * 86400_000).toISOString();
  const starszeWygasniecie = new Date(Date.now() + 10 * 86400_000).toISOString();
  const nowszy = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTEVENT0000000000000002',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654321', username: 'NewName' },
      expires_at: nowszeWygasniecie,
    },
  }), env);
  const starszy = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTEVENT0000000000000003',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654321', username: 'OldName' },
      expires_at: starszeWygasniecie,
    },
  }), env);
  assert.equal(nowszy.status, 200);
  assert.equal(starszy.status, 200);
  const indeks = env.zapisy.filter((x) => x.klucz === 'sub:user_id:987654321').at(-1);
  assert.equal(JSON.parse(indeks.wartosc).username, 'NewName');
  assert.equal(JSON.parse(indeks.wartosc).expires_at, nowszeWygasniecie);
});

test('webhook z identycznym expires_at nie nadpisuje metadanych ani indeksu po Kick User ID', async () => {
  const env = utworzEnv();
  const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();

  const first = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTEVENT0000000000000101',
    eventType: 'channel.subscription.renewal',
    subscription: identyfikatory['channel.subscription.renewal'],
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654330', username: 'CurrentName' },
      expires_at: expiresAt,
    },
  }), env);
  const equalExpiry = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTEVENT0000000000000102',
    eventType: 'channel.subscription.new',
    subscription: identyfikatory['channel.subscription.new'],
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654330', username: 'ReusedName' },
      expires_at: expiresAt,
    },
  }), env);

  assert.equal(first.status, 200);
  assert.equal(equalExpiry.status, 200);
  const index = await env.SUBS_KV.get('sub:user_id:987654330', 'json');
  assert.equal(index.username, 'CurrentName');
  assert.equal(index.source, 'channel.subscription.renewal');
  assert.equal(index.expires_at, expiresAt);

  const original = await env.SUBS_KV.get('sub:currentname', 'json');
  assert.equal(original.username, 'CurrentName');
  assert.equal(original.source, 'channel.subscription.renewal');
});

test('webhook nie przypisuje historycznego rekordu tylko na podstawie ponownie użytego nicku', async () => {
  const env = utworzEnv();
  const nowszeWygasniecie = new Date(Date.now() + 30 * 86400_000).toISOString();
  const starszeWygasniecie = new Date(Date.now() + 10 * 86400_000).toISOString();
  await env.SUBS_KV.put('sub:historicuser', JSON.stringify({
    user_id: '',
    username: 'HistoricUser',
    expires_at: nowszeWygasniecie,
    source: 'channel.subscription.renewal',
    updated_at: new Date().toISOString(),
  }));

  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTEVENT0000000000000005',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654322', username: 'HistoricUser' },
      expires_at: starszeWygasniecie,
    },
  }), env);

  assert.equal(response.status, 200);
  const poNicku = await env.SUBS_KV.get('sub:historicuser', 'json');
  const poId = await env.SUBS_KV.get('sub:user_id:987654322', 'json');
  assert.equal(poNicku.user_id, '');
  assert.equal(poNicku.expires_at, nowszeWygasniecie);
  assert.equal(poNicku.source, 'channel.subscription.renewal');
  assert.equal(poId.user_id, '987654322');
  assert.equal(poId.expires_at, starszeWygasniecie);
});

test('KV odrzuca cały gift webhook z choć jednym niepoprawnym odbiorcą', async () => {
  const env = utworzEnv();
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01TESTEVENT0000000000000111',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees: [
        { user_id: '987654340', username: 'ValidGiftRecipient' },
        { user_id: 'invalid-id', username: 'InvalidGiftRecipient' },
      ],
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
  }), env);

  assert.equal(response.status, 400);
  assert.equal(await response.text(), 'Invalid gifted subscription recipients');
  assert.equal(env.zapisy.length, 0);
});

test('KV webhook odrzuca prezent zbyt duży dla budżetu operacji przed zapisami', async () => {
  const env = utworzEnv();
  const giftees = Array.from({ length: 201 }, (_, i) => ({
    user_id: String(900000000 + i),
    username: `GiftUser${i}`,
  }));
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01TESTEVENT0000000000000004',
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees,
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
  }), env);
  assert.equal(response.status, 413);
  assert.equal(env.zapisy.length, 0);
});

test('odrzuca zbyt duże body strumieniowe bez Content-Length przed buforowaniem całości', async () => {
  const env = utworzEnv();
  const request = new Request('https://worker.test/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(256_001));
        controller.close();
      },
    }),
    duplex: 'half',
  });
  const response = await worker.fetch(request, env);
  assert.equal(response.status, 413);
  assert.equal(env.zapisy.length, 0);
});



async function utworzEnvD1(stanWebhooka, {
  przejecieChanges = 0,
  finalizacjaChanges = 1,
  batchChanges = 1,
} = {}) {
  const env = utworzEnv();
  const d1Operacje = [];
  env.D1_ENABLED = 'true';
  env.DB = {
    prepare(sql) {
      return {
        sql,
        bind(...args) {
          return {
            sql, args,
            async run() {
              d1Operacje.push({ typ: 'run', sql, args });
              const changes = sql.includes('INSERT OR IGNORE INTO webhook_events')
                ? przejecieChanges
                : sql.includes("SET status = 'processing'") ? 0 : finalizacjaChanges;
              return { success: true, meta: { changes } };
            },
            async first() {
              d1Operacje.push({ typ: 'first', sql, args });
              return stanWebhooka;
            },
            async all() { return { success: true, results: [] }; },
          };
        },
      };
    },
    async batch(polecenia) {
      d1Operacje.push({ typ: 'batch', polecenia });
      return polecenia.map(() => ({ success: true, meta: { changes: batchChanges } }));
    },
  };
  env.d1Operacje = d1Operacje;
  await env.SUBS_KV.put('config:broadcaster_username', 'testchannel');
  const poprzedniGetByName = env.OAUTH_TOKENS.getByName.bind(env.OAUTH_TOKENS);
  env.OAUTH_TOKENS.getByName = (nazwa) => {
    if (nazwa === 'cutover-registry') {
      return {
        async pobierzGlobalnyStanCutoveru() {
          return { broadcaster_id: broadcasterId, backend: 'd1' };
        },
        async oznaczGlobalnyCutoverD1() { return true; },
      };
    }
    if (nazwa === `cutover-${broadcasterId}`) {
      return {
        async pobierzStanCutoveru(id) {
          assert.equal(id, broadcasterId);
          return 'd1';
        },
        async oznaczCutoverD1(id) {
          assert.equal(id, broadcasterId);
          return true;
        },
      };
    }
    return poprzedniGetByName(nazwa);
  };
  return env;
}

test('D1 przetwarza webhook new i zapisuje subskrypcję', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.new',
    eventId: '01D1NEW000000000000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654321', username: 'D1NewUser' },
      expires_at: expiresAt,
    },
  }), env);
  assert.equal(response.status, 200);
  const inserts = env.d1Operacje.flatMap(x => x.polecenia || [])
    .filter(x => x.sql.includes('INSERT INTO subscriptions'));
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0].args.slice(0, 6), [
    broadcasterId, 'id:987654321', '987654321', 'D1NewUser',
    Date.parse(expiresAt), 'channel.subscription.new',
  ]);
});

test('D1 przetwarza webhook renewal i zachowuje źródło odnowienia', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const expiresAt = new Date(Date.now() + 60 * 86400_000).toISOString();
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.renewal',
    subscription: identyfikatory['channel.subscription.renewal'],
    eventId: '01D1RENEWAL000000000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654322', username: 'D1RenewedUser' },
      expires_at: expiresAt,
    },
  }), env);
  assert.equal(response.status, 200);
  const inserts = env.d1Operacje.flatMap(x => x.polecenia || [])
    .filter(x => x.sql.includes('INSERT INTO subscriptions'));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].args[5], 'channel.subscription.renewal');
  assert.equal(inserts[0].args[4], Date.parse(expiresAt));
});

test('D1 nie aktualizuje metadanych subskrypcji przy identycznym expires_at', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.renewal',
    subscription: identyfikatory['channel.subscription.renewal'],
    eventId: '01D1EQUALEXPIRY00000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      subscriber: { user_id: '987654399', username: 'D1EqualExpiry' },
      expires_at: expiresAt,
    },
  }), env);

  assert.equal(response.status, 200);
  const insert = env.d1Operacje.flatMap((operation) => operation.polecenia || [])
    .find((statement) => statement.sql.includes('INSERT INTO subscriptions'));
  assert.ok(insert);
  assert.match(insert.sql, /WHEN excluded\.expires_at_ms > subscriptions\.expires_at_ms/);
  assert.doesNotMatch(insert.sql, /WHEN excluded\.expires_at_ms >= subscriptions\.expires_at_ms/);
});

test('D1 przetwarza webhook gifts i zapisuje każdego odbiorcę', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  const recipients = [
    { user_id: '987654323', username: 'D1GiftOne' },
    { user_id: '987654324', username: 'D1GiftTwo' },
  ];
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01D1GIFTS0000000000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees: recipients,
      expires_at: expiresAt,
    },
  }), env);
  assert.equal(response.status, 200);
  const inserts = env.d1Operacje.flatMap(x => x.polecenia || [])
    .filter(x => x.sql.includes('INSERT INTO subscriptions'));
  assert.equal(inserts.length, 2);
  assert.deepEqual(inserts.map(x => x.args[2]), ['987654323', '987654324']);
  assert.ok(inserts.every(x => x.args[5] === 'channel.subscription.gifts'));
});

test('D1 przyjmuje dokładnie 500 odbiorców gift subscriptions', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const giftees = Array.from({ length: 500 }, (_, i) => ({
    user_id: String(987650000 + i), username: `D1GiftUser${i}`,
  }));
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01D1GIFTS5000000000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees,
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
  }), env);
  assert.equal(response.status, 200);
  const inserts = env.d1Operacje.flatMap(x => x.polecenia || [])
    .filter(x => x.sql.includes('INSERT INTO subscriptions'));
  assert.equal(inserts.length, 500);
});

test('KV przyjmuje dokładnie 200 odbiorców gift subscriptions', async () => {
  const env = utworzEnv();
  const giftees = Array.from({ length: 200 }, (_, i) => ({
    user_id: String(987660000 + i), username: `KVGiftUser${i}`,
  }));
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01KVGIFTS2000000000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees,
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
  }), env);
  assert.equal(response.status, 200);
  assert.equal(env.zapisy.filter(x => x.klucz.startsWith('sub:') && !x.klucz.startsWith('sub:user_id:')).length, 200);
});

test('D1 zachowuje HTTP 400 dla niepoprawnego payloadu subskrypcji', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01D1BADPAYLOAD00000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      expires_at: new Date(Date.now() + 86400_000).toISOString(),
    },
  }), env);
  assert.equal(response.status, 400);
  assert.equal(await response.text(), 'Invalid subscription payload');
  assert.ok(env.d1Operacje.some(x => x.typ === 'run' && x.sql.includes("SET status = 'failed'")));
});

test('D1 odrzuca cały gift webhook z choć jednym niepoprawnym odbiorcą', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01D1MIXEDGIFT000000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees: [
        { user_id: '987654341', username: 'D1ValidGiftRecipient' },
        { user_id: 'invalid-id', username: 'D1InvalidGiftRecipient' },
      ],
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    },
  }), env);

  assert.equal(response.status, 400);
  assert.equal(await response.text(), 'Invalid gifted subscription recipients');
  assert.equal(env.d1Operacje.flatMap((operation) => operation.polecenia || [])
    .filter((statement) => statement.sql.includes('INSERT INTO subscriptions')).length, 0);
});

test('D1 odrzuca gift ponad limit HTTP 413 bez zapisu subskrypcji', async () => {
  const env = await utworzEnvD1(null, { przejecieChanges: 1 });
  const giftees = Array.from({ length: 501 }, (_, i) => ({
    user_id: String(900000000 + i), username: `GiftUser${i}`,
  }));
  const response = await worker.fetch(await utworzZadanie(env, {
    eventType: 'channel.subscription.gifts',
    subscription: identyfikatory['channel.subscription.gifts'],
    eventId: '01D1GIFTLIMIT000000000000001',
    payload: {
      broadcaster: { user_id: broadcasterId, username: 'testchannel' },
      giftees,
      expires_at: new Date(Date.now() + 86400_000).toISOString(),
    },
  }), env);
  assert.equal(response.status, 413);
  assert.equal(env.d1Operacje.flatMap(x => x.polecenia || [])
    .filter(x => x.sql.includes('INSERT INTO subscriptions')).length, 0);
});

test('D1 aktywny duplikat webhooka zwraca 503, aby Kick ponowił dostawę', async () => {
  const env = await utworzEnvD1({
    event_type: 'channel.subscription.new',
    status: 'processing',
  });
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01D1PROCESSING000000000000001',
  }), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '5');
});

test('D1 zakończony duplikat webhooka zwraca 200', async () => {
  const env = await utworzEnvD1({
    event_type: 'channel.subscription.new',
    status: 'processed',
  });
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01D1PROCESSED00000000000001',
  }), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'Duplicate event');
});

test('D1 odrzuca ponowne użycie ID webhooka dla innego typu eventu', async () => {
  const env = await utworzEnvD1({
    event_type: 'channel.subscription.new',
    status: 'processed',
  });
  const response = await worker.fetch(await utworzZadanie(env, {
    eventId: '01D1CONFLICT000000000000001',
    eventType: 'channel.subscription.renewal',
    subscription: identyfikatory['channel.subscription.renewal'],
  }), env);
  assert.equal(response.status, 409);
});

test('nieznana jawna wartość MIGRATION_WRITE_FREEZE blokuje webhooki', async () => {
  const env = utworzEnv();
  env.MIGRATION_WRITE_FREEZE = 'TRUE';
  const response = await worker.fetch(await utworzZadanie(env), env);
  assert.equal(response.status, 503);
  assert.equal(env.zapisy.length, 0);
});
