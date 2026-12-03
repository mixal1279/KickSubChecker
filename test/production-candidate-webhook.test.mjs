import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
globalThis.crypto ??= webcrypto;
import worker from '../production-candidate/worker.js';

const broadcasterId = '78095619';
const subscriptionIds = {
  'channel.subscription.new': '01JABCDEF0123456789ABCDE01',
  'channel.subscription.renewal': '01JABCDEF0123456789ABCDE02',
  'channel.subscription.gifts': '01JABCDEF0123456789ABCDE03',
};
const values = new Map([
  ['kick:webhook:subscription_ids', JSON.stringify(subscriptionIds)],
]);
const writes = [];
let eventReadBarrier = null;
const kv = {
  async get(key, type) {
    if (eventReadBarrier && key === eventReadBarrier.key) {
      eventReadBarrier.reads++;
      if (eventReadBarrier.reads === 2) eventReadBarrier.release();
      await eventReadBarrier.promise;
    }
    const value = values.get(key) ?? null;
    if (type === 'json' && typeof value === 'string') {
      try { return JSON.parse(value); } catch { return null; }
    }
    return value;
  },
  async put(key, value, options) {
    writes.push({ key, value, options });
    values.set(key, value);
  },
  async delete(key) { values.delete(key); },
};

const keyPair = await crypto.subtle.generateKey({
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}, true, ['sign', 'verify']);
const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
let binaryKey = '';
for (const byte of spki) binaryKey += String.fromCharCode(byte);
const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${btoa(binaryKey).match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  assert.equal(String(input), 'https://api.kick.com/public/v1/public-key');
  return new Response(JSON.stringify({ data: { public_key: publicKeyPem } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

const env = { SUBS_KV: kv, KICK_BROADCASTER_ID: broadcasterId };
const basePayload = (overrides = {}) => ({
  broadcaster: { user_id: broadcasterId, username: 'ljaylive' },
  expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
  subscriber: { user_id: '700001', username: 'CandidateTestUser' },
  ...overrides,
});

async function request({
  id = `candidate-${crypto.randomUUID()}`,
  type = 'channel.subscription.new',
  version = '1',
  subscriptionId = subscriptionIds[type],
  payload = basePayload(),
  tamper = false,
} = {}) {
  const timestamp = new Date().toISOString();
  const body = JSON.stringify(payload);
  const bytes = new Uint8Array(await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', keyPair.privateKey,
    new TextEncoder().encode(`${id}.${timestamp}.${body}`),
  ));
  if (tamper) bytes[0] ^= 0xff;
  let signature = '';
  for (const byte of bytes) signature += String.fromCharCode(byte);
  return new Request('https://candidate.test/webhook', {
    method: 'POST',
    headers: {
      'Kick-Event-Message-Id': id,
      'Kick-Event-Message-Timestamp': timestamp,
      'Kick-Event-Signature': btoa(signature),
      'Kick-Event-Type': type,
      'Kick-Event-Version': version,
      'Kick-Event-Subscription-Id': subscriptionId,
    },
    body,
  });
}
async function send(options) { return worker.fetch(await request(options), env); }
async function expect(label, options, status, body) {
  const response = await send(options);
  const text = await response.text();
  assert.equal(response.status, status, `${label}: ${text}`);
  if (body !== undefined) assert.equal(text, body, label);
  console.log(`✓ ${label} — HTTP ${status}`);
}

try {
  await expect('Poprawny event — kandydat produkcyjny', { id: 'candidate-valid-001' }, 200, 'OK');
  assert.ok(values.has('sub:candidatetestuser'));
  await expect('Powtórzony event', { id: 'candidate-valid-001' }, 200, 'Duplicate event');
  await expect('Nieprawidłowy podpis', { id: 'candidate-bad-signature', tamper: true }, 401, 'Invalid signature or stale event');
  await expect('Nieznane ID subskrypcji', {
    id: 'candidate-unknown-subscription', subscriptionId: '01JABCDEF0123456789ABCDE99',
  }, 403, 'Unknown webhook subscription');
  await expect('Inny broadcaster', {
    id: 'candidate-wrong-broadcaster',
    payload: basePayload({ broadcaster: { user_id: '99999999', username: 'other' } }),
  }, 403, 'Broadcaster mismatch');
  await expect('Nieobsługiwana wersja eventu', {
    id: 'candidate-version-2', version: '2',
  }, 400, 'Unsupported event type or version');
  await expect('Nieprawidłowy odbiorca', {
    id: 'candidate-invalid-recipient',
    payload: basePayload({ subscriber: { user_id: 'abc', username: 'bad user' } }),
  }, 400, 'Invalid subscription recipient');

  // Characterization test: KV has no atomic claim. Both requests are deliberately
  // paused at the same dedupe read so the race can be reproduced deterministically.
  const raceId = 'candidate-concurrent-duplicate';
  let release;
  const barrierPromise = new Promise((resolve) => { release = resolve; });
  eventReadBarrier = { key: `kick:event:${raceId}`, reads: 0, promise: barrierPromise, release };
  const before = writes.filter((item) => item.key === 'sub:concurrentcandidate').length;
  const payload = basePayload({ subscriber: { user_id: '700099', username: 'ConcurrentCandidate' } });
  const [a, b] = await Promise.all([
    send({ id: raceId, payload }),
    send({ id: raceId, payload }),
  ]);
  eventReadBarrier = null;
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const duplicateWrites = writes.filter((item) => item.key === 'sub:concurrentcandidate').length - before;
  assert.equal(duplicateWrites, 2, 'Expected characterization: KV dedupe race allows both requests to process');
  console.log('⚠ Wyścig KV odtworzony: oba równoległe żądania przetworzyły ten sam event (znane ograniczenie).');

  console.log('\nTesty production-candidate/worker.js zakończone.');
} finally {
  globalThis.fetch = originalFetch;
}
