import '../test/setup.js';
import assert from 'node:assert/strict';
import worker from '../index.js';

const broadcasterId = '123456789';
const eventSubscriptionIds = {
  'channel.subscription.new': '01JABCDEF0123456789ABCDE01',
  'channel.subscription.renewal': '01JABCDEF0123456789ABCDE02',
  'channel.subscription.gifts': '01JABCDEF0123456789ABCDE03',
};
const eventState = new Map();
const stored = new Map();
const writes = [];

const keyPair = await crypto.subtle.generateKey({
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}, true, ['sign', 'verify']);
const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
let binaryKey = '';
for (const byte of spki) binaryKey += String.fromCharCode(byte);
let publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${btoa(binaryKey).match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
let activeKeyPair = keyPair;
let endpointPublicKeyPem = publicKeyPem;
let endpointStatuses = [];

let publicKeyFetches = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  assert.equal(String(input), 'https://api.kick.com/public/v1/public-key');
  publicKeyFetches++;
  const status = endpointStatuses.length ? endpointStatuses.shift() : 200;
  return new Response(status === 200 ? JSON.stringify({ public_key: endpointPublicKeyPem }) : 'temporary endpoint failure', {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
};
stored.set('config:broadcaster_id', broadcasterId);
stored.set('kick:webhook:subscription_ids', JSON.stringify(eventSubscriptionIds));

function createCoordinator() {
  let subscriptionLock = null;
  return {
    async zarezerwujBlokade(name, _leaseMs) {
      if (name !== 'subscriptions' || subscriptionLock) return null;
      subscriptionLock = crypto.randomUUID();
      return subscriptionLock;
    },
    async odnówBlokade(name, lockId, _leaseMs) {
      return name === 'subscriptions' && subscriptionLock === lockId;
    },
    async zwolnijBlokade(name, lockId) {
      if (name !== 'subscriptions' || subscriptionLock !== lockId) return false;
      subscriptionLock = null;
      return true;
    },
    async przejmijWebhookKV({ eventId, eventType }) {
      const existing = eventState.get(eventId);
      if (existing && existing.eventType !== eventType) return { status: 'conflict' };
      if (existing?.status === 'processed') return { status: 'processed' };
      if (existing?.status === 'processing') return { status: 'processing' };
      const leaseToken = crypto.randomUUID();
      eventState.set(eventId, { eventType, status: 'processing', leaseToken });
      return { status: 'acquired', leaseToken };
    },
    async odnówWebhookKV({ eventId, leaseToken }) {
      const current = eventState.get(eventId);
      return Boolean(current && current.status === 'processing' && current.leaseToken === leaseToken);
    },
    async zakonczWebhookKV({ eventId, leaseToken }) {
      const current = eventState.get(eventId);
      if (!current || current.status !== 'processing' || current.leaseToken !== leaseToken) return false;
      current.status = 'processed';
      current.leaseToken = null;
      return true;
    },
    async oznaczWebhookKVNieudany({ eventId, leaseToken }) {
      const current = eventState.get(eventId);
      if (!current || current.status !== 'processing' || current.leaseToken !== leaseToken) return false;
      current.status = 'failed';
      current.leaseToken = null;
      return true;
    },
  };
}

const coordinator = createCoordinator();
function createPublicKeyCoordinator() {
  let lock = null;
  return {
    async zarezerwujBlokade(name, _leaseMs) {
      if (name !== 'public-key' || lock) return null;
      lock = crypto.randomUUID();
      return lock;
    },
    async zwolnijBlokade(name, lockId) {
      if (name !== 'public-key' || lock !== lockId) return false;
      lock = null;
      return true;
    },
  };
}
const publicKeyCoordinator = createPublicKeyCoordinator();
const env = {
  D1_ENABLED: 'false',
  KICK_BROADCASTER_ID: broadcasterId,
  SUBS_KV: {
    async get(key, type) {
      const value = stored.get(key) ?? null;
      if (type === 'json' && typeof value === 'string') {
        try { return JSON.parse(value); } catch { return null; }
      }
      return value;
    },
    async put(key, value) {
      stored.set(key, value);
      writes.push({ key, value });
    },
    async delete(key) {
      stored.delete(key);
    },
  },
  OAUTH_TOKENS: {
    getByName(name) {
      if (name === `webhook-${broadcasterId}`) return coordinator;
      if (name === 'kick-public-key') return publicKeyCoordinator;
      if (name === 'cutover-registry') {
        return {
          async pobierzGlobalnyStanCutoveru() { return null; },
          async oznaczGlobalnyCutoverD1() { return true; },
        };
      }
      if (name === `cutover-${broadcasterId}`) {
        return {
          async pobierzStanCutoveru() { return null; },
          async oznaczCutoverD1() { return true; },
        };
      }
      throw new Error(`Unexpected Durable Object: ${name}`);
    },
  },
};

function makePayload(eventType, overrides = {}) {
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const base = {
    broadcaster: { user_id: broadcasterId, username: 'synthetictestchannel' },
    expires_at: expiresAt,
  };
  if (eventType === 'channel.subscription.gifts') {
    return {
      ...base,
      giftees: [
        { user_id: '700003', username: 'RunnerGiftOne' },
        { user_id: '700004', username: 'RunnerGiftTwo' },
      ],
      ...overrides,
    };
  }
  return {
    ...base,
    subscriber: { user_id: '700001', username: 'RunnerSubscriber' },
    ...overrides,
  };
}

async function makeRequest({
  eventType = 'channel.subscription.new',
  eventId = `synthetic-${crypto.randomUUID()}`,
  payload = makePayload(eventType),
  version = '1',
  subscriptionId = eventSubscriptionIds[eventType],
  tamperSignature = false,
} = {}) {
  const timestamp = new Date().toISOString();
  const body = JSON.stringify(payload);
  const signedMessage = `${eventId}.${timestamp}.${body}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    activeKeyPair.privateKey,
    new TextEncoder().encode(signedMessage),
  ));
  if (tamperSignature) signature[0] ^= 0xff;

  let binarySignature = '';
  for (const byte of signature) binarySignature += String.fromCharCode(byte);
  return new Request('https://worker.test/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Kick-Event-Message-Id': eventId,
      'Kick-Event-Message-Timestamp': timestamp,
      'Kick-Event-Signature': btoa(binarySignature),
      'Kick-Event-Type': eventType,
      'Kick-Event-Version': version,
      'Kick-Event-Subscription-Id': subscriptionId,
    },
    body,
  });
}

async function send(options) {
  return worker.fetch(await makeRequest(options), env);
}

async function expectStatus(label, options, expectedStatus, expectedBody) {
  const response = await send(options);
  const body = await response.text();
  assert.equal(response.status, expectedStatus, `${label}: unexpected HTTP status; body=${body}`);
  if (expectedBody !== undefined) assert.equal(body, expectedBody, `${label}: unexpected response body`);
  console.log(`✓ ${label} — HTTP ${response.status}`);
  return response;
}

endpointStatuses = [503, 200];
const newExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
await expectStatus('Nowa subskrypcja', {
  eventType: 'channel.subscription.new',
  eventId: 'synthetic-new-0001',
  payload: makePayload('channel.subscription.new', {
    expires_at: newExpiry,
    subscriber: { user_id: '700001', username: 'RunnerSubscriber' },
  }),
}, 200, 'OK');
assert.equal(publicKeyFetches, 2, 'Worker must retry one transient HTTP 503 from the official Kick endpoint');
assert.equal(await env.SUBS_KV.get('kick:public_key'), publicKeyPem, 'Fetched public key must be cached');
assert.equal((await env.SUBS_KV.get('sub:runnersubscriber', 'json'))?.source, 'channel.subscription.new');

const fetchCountBeforeBadCache = publicKeyFetches;
await env.SUBS_KV.put('kick:public_key', 'not-a-valid-pem');
await expectStatus('Uszkodzony cache klucza — ponowne pobranie', {
  eventId: 'synthetic-bad-key-cache-0009',
}, 200, 'OK');
assert.equal(publicKeyFetches, fetchCountBeforeBadCache + 1);
assert.equal(await env.SUBS_KV.get('kick:public_key'), publicKeyPem);

const rotatedPair = await crypto.subtle.generateKey({
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}, true, ['sign', 'verify']);
const rotatedSpki = new Uint8Array(await crypto.subtle.exportKey('spki', rotatedPair.publicKey));
let rotatedBinaryKey = '';
for (const byte of rotatedSpki) rotatedBinaryKey += String.fromCharCode(byte);
const rotatedPublicKeyPem = `-----BEGIN PUBLIC KEY-----\n${btoa(rotatedBinaryKey).match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
activeKeyPair = rotatedPair;
endpointPublicKeyPem = rotatedPublicKeyPem;
const fetchCountBeforeRotation = publicKeyFetches;
await expectStatus('Rotacja klucza przy aktywnym cache — automatyczne odświeżenie', {
  eventId: 'synthetic-key-rotation-0011',
}, 200, 'OK');
assert.equal(publicKeyFetches, fetchCountBeforeRotation + 1);
assert.equal(await env.SUBS_KV.get('kick:public_key'), rotatedPublicKeyPem);
publicKeyPem = rotatedPublicKeyPem;

const fetchCountBeforeOutage = publicKeyFetches;
await env.SUBS_KV.delete('kick:public_key');
await env.SUBS_KV.delete('kick:public_key:refresh_cooldown');
endpointStatuses = [503, 503];
await expectStatus('Niedostępne API klucza — bezpieczne odrzucenie', {
  eventId: 'synthetic-key-endpoint-outage-0010',
}, 401, 'Invalid signature or stale event');
assert.equal(publicKeyFetches, fetchCountBeforeOutage + 2);
endpointStatuses = [];
await expectStatus('Odzyskanie po awarii API klucza', {
  eventId: 'synthetic-key-endpoint-recovery-0012',
}, 200, 'OK');
assert.equal(await env.SUBS_KV.get('kick:public_key'), rotatedPublicKeyPem);

const renewalExpiry = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
await expectStatus('Odnowienie subskrypcji', {
  eventType: 'channel.subscription.renewal',
  eventId: 'synthetic-renewal-0002',
  payload: makePayload('channel.subscription.renewal', {
    expires_at: renewalExpiry,
    subscriber: { user_id: '700001', username: 'RunnerSubscriber' },
  }),
}, 200, 'OK');
const renewed = await env.SUBS_KV.get('sub:runnersubscriber', 'json');
assert.equal(renewed?.source, 'channel.subscription.renewal');
assert.equal(renewed?.expires_at, renewalExpiry);

await expectStatus('Prezenty subskrypcji (2 odbiorców)', {
  eventType: 'channel.subscription.gifts',
  eventId: 'synthetic-gifts-0003',
}, 200, 'OK');
assert.equal((await env.SUBS_KV.get('sub:runnergiftone', 'json'))?.source, 'channel.subscription.gifts');
assert.equal((await env.SUBS_KV.get('sub:runnergifttwo', 'json'))?.source, 'channel.subscription.gifts');

const duplicateEvent = {
  eventType: 'channel.subscription.new',
  eventId: 'synthetic-duplicate-0004',
  payload: makePayload('channel.subscription.new', {
    subscriber: { user_id: '700005', username: 'RunnerDuplicate' },
  }),
};
await expectStatus('Pierwsza dostawa eventu', duplicateEvent, 200, 'OK');
const writesAfterFirstDelivery = writes.length;
await expectStatus('Ponowna dostawa tego samego eventu', duplicateEvent, 200, 'Duplicate event');
assert.equal(writes.length, writesAfterFirstDelivery, 'Duplicate delivery must not write subscription data');

const retryEvent = {
  eventType: 'channel.subscription.new',
  eventId: 'synthetic-retry-0010',
  payload: makePayload('channel.subscription.new', {
    subscriber: { user_id: '700006', username: 'RunnerRetry' },
  }),
};
const originalPut = env.SUBS_KV.put.bind(env.SUBS_KV);
let failFirstWrite = true;
env.SUBS_KV.put = async (key, value) => {
  if (key === 'sub:runnerretry' && failFirstWrite) {
    failFirstWrite = false;
    throw new Error('synthetic write failure');
  }
  return originalPut(key, value);
};
await expectStatus('Awaria zapisu — event pozostaje do ponowienia', retryEvent, 500, 'Webhook processing failed');
await expectStatus('Ponowienie po błędzie zapisu', retryEvent, 200, 'OK');
env.SUBS_KV.put = originalPut;
assert.equal((await env.SUBS_KV.get('sub:runnerretry', 'json'))?.user_id, '700006');

const conflictEventId = 'synthetic-event-id-conflict-0011';
await expectStatus('Pierwszy event przed sprawdzeniem konfliktu ID', {
  eventType: 'channel.subscription.new',
  eventId: conflictEventId,
  payload: makePayload('channel.subscription.new', {
    subscriber: { user_id: '700007', username: 'RunnerConflict' },
  }),
}, 200, 'OK');
await expectStatus('Ponowne użycie ID dla innego typu eventu', {
  eventType: 'channel.subscription.renewal',
  eventId: conflictEventId,
  payload: makePayload('channel.subscription.renewal', {
    subscriber: { user_id: '700007', username: 'RunnerConflict' },
  }),
}, 409, 'Webhook event ID conflict');

await expectStatus('Nieprawidłowy podpis', {
  eventId: 'synthetic-invalid-signature-0005',
  tamperSignature: true,
}, 401, 'Invalid signature or stale event');
await expectStatus('Nieznany identyfikator subskrypcji webhooka', {
  eventId: 'synthetic-unknown-subscription-0006',
  subscriptionId: '01JABCDEF0123456789ABCDE99',
}, 403, 'Unknown webhook subscription');
await expectStatus('Event z innego kanału', {
  eventId: 'synthetic-wrong-channel-0007',
  payload: makePayload('channel.subscription.new', {
    broadcaster: { user_id: '999999999', username: 'otherchannel' },
  }),
}, 403, 'Broadcaster mismatch');
await expectStatus('Nieobsługiwana wersja eventu', {
  eventId: 'synthetic-unsupported-version-0008',
  version: '2',
}, 400, 'Unsupported event type or version');

console.log('\nWszystkie syntetyczne testy webhooków zakończone sukcesem.');
globalThis.fetch = originalFetch;
console.log('Uwaga: test używa lokalnego klucza RSA i mockuje oficjalny endpoint klucza Kick oraz KV/Durable Objects; nie potwierdza podpisu prawdziwego Kick.');
