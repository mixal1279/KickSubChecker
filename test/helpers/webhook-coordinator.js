export function createWebhookCoordinator({
  now = () => Date.now(),
  initialLocks = {},
} = {}) {
  const events = new Map();
  const locks = new Map();
  for (const [name, value] of Object.entries(initialLocks)) {
    locks.set(name, { token: value.token, expiresAt: value.expiresAt });
  }

  const leaseMs = 5 * 60 * 1000;
  const retentionMs = 30 * 24 * 60 * 60 * 1000;

  return {
    async zarezerwujBlokade(name, requestedLeaseMs = 120_000) {
      if (typeof name !== 'string' || !name) return null;
      const current = locks.get(name);
      const timestamp = now();
      if (current && current.expiresAt > timestamp) return null;
      const token = crypto.randomUUID();
      locks.set(name, { token, expiresAt: timestamp + requestedLeaseMs });
      return token;
    },

    async odnówBlokade(name, token, requestedLeaseMs = 120_000) {
      const current = locks.get(name);
      const timestamp = now();
      if (!current || current.token !== token || current.expiresAt <= timestamp) return false;
      current.expiresAt = timestamp + requestedLeaseMs;
      return true;
    },

    async zwolnijBlokade(name, token) {
      const current = locks.get(name);
      if (!current || current.token !== token) return false;
      locks.delete(name);
      return true;
    },

    async przejmijWebhookKV({ eventId, eventType }) {
      if (typeof eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(eventId)) {
        throw new TypeError('Nieprawidłowe ID webhooka.');
      }
      if (!['channel.subscription.new', 'channel.subscription.renewal', 'channel.subscription.gifts'].includes(eventType)) {
        throw new TypeError('Nieobsługiwany typ webhooka.');
      }
      const timestamp = now();
      for (const [id, current] of events) {
        if (current.expiresAt <= timestamp
          && (current.status !== 'processing' || current.leaseExpiresAt <= timestamp)) {
          events.delete(id);
        }
      }

      const current = events.get(eventId);
      if (current && current.eventType !== eventType) return { status: 'conflict' };
      if (current && current.expiresAt > timestamp && current.status === 'processed') {
        return { status: 'processed' };
      }
      if (current && current.status === 'processing' && current.leaseExpiresAt > timestamp) {
        return { status: 'processing' };
      }
      const anotherActiveEvent = [...events.values()].some(
        (entry) => entry.status === 'processing' && entry.leaseExpiresAt > timestamp,
      );
      if (anotherActiveEvent) return { status: 'processing' };

      const leaseToken = crypto.randomUUID();
      events.set(eventId, {
        eventType,
        status: 'processing',
        leaseToken,
        leaseExpiresAt: timestamp + leaseMs,
        expiresAt: timestamp + retentionMs,
      });
      return { status: 'acquired', leaseToken };
    },

    async odnówWebhookKV({ eventId, leaseToken }) {
      const current = events.get(eventId);
      const timestamp = now();
      if (!current || current.status !== 'processing' || current.leaseToken !== leaseToken
        || current.leaseExpiresAt <= timestamp) return false;
      current.leaseExpiresAt = timestamp + leaseMs;
      return true;
    },

    async zakonczWebhookKV({ eventId, leaseToken }) {
      const current = events.get(eventId);
      const timestamp = now();
      if (!current || current.status !== 'processing' || current.leaseToken !== leaseToken
        || current.leaseExpiresAt <= timestamp) return false;
      current.status = 'processed';
      current.leaseToken = null;
      current.leaseExpiresAt = null;
      current.expiresAt = timestamp + retentionMs;
      return true;
    },

    async oznaczWebhookKVNieudany({ eventId, leaseToken }) {
      const current = events.get(eventId);
      const timestamp = now();
      if (!current || current.status !== 'processing' || current.leaseToken !== leaseToken
        || current.leaseExpiresAt <= timestamp) return false;
      current.status = 'failed';
      current.leaseToken = null;
      current.leaseExpiresAt = null;
      return true;
    },

    inspect() {
      return { events, locks };
    },
  };
}
