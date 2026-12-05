import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebhookCoordinator } from './helpers/webhook-coordinator.js';

test('webhook coordinator matches DO conflict, duplicate, and channel-wide lease behavior', async () => {
  let now = 1_000;
  const coordinator = createWebhookCoordinator({ now: () => now });

  const first = await coordinator.przejmijWebhookKV({
    eventId: 'event-one',
    eventType: 'channel.subscription.new',
  });
  assert.equal(first.status, 'acquired');

  const conflict = await coordinator.przejmijWebhookKV({
    eventId: 'event-one',
    eventType: 'channel.subscription.renewal',
  });
  assert.deepEqual(conflict, { status: 'conflict' });

  const otherEvent = await coordinator.przejmijWebhookKV({
    eventId: 'event-two',
    eventType: 'channel.subscription.new',
  });
  assert.deepEqual(otherEvent, { status: 'processing' });

  now += 5 * 60 * 1000 + 1;
  assert.equal(await coordinator.odnówWebhookKV({
    eventId: 'event-one',
    leaseToken: first.leaseToken,
  }), false);

  const acquiredAfterExpiry = await coordinator.przejmijWebhookKV({
    eventId: 'event-two',
    eventType: 'channel.subscription.new',
  });
  assert.equal(acquiredAfterExpiry.status, 'acquired');
  assert.equal(await coordinator.zakonczWebhookKV({
    eventId: 'event-two',
    leaseToken: acquiredAfterExpiry.leaseToken,
  }), true);

  const duplicate = await coordinator.przejmijWebhookKV({
    eventId: 'event-two',
    eventType: 'channel.subscription.new',
  });
  assert.deepEqual(duplicate, { status: 'processed' });
});

test('webhook coordinator expires named locks and rejects stale renewals', async () => {
  let now = 10_000;
  const coordinator = createWebhookCoordinator({ now: () => now });
  const first = await coordinator.zarezerwujBlokade('subscriptions', 1_000);
  assert.ok(first);
  assert.equal(await coordinator.zarezerwujBlokade('subscriptions', 1_000), null);

  now += 1_001;
  const second = await coordinator.zarezerwujBlokade('subscriptions', 1_000);
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(await coordinator.odnówBlokade('subscriptions', first, 1_000), false);
  assert.equal(await coordinator.odnówBlokade('subscriptions', second, 1_000), true);
});
