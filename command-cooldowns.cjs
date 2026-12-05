'use strict';

class CommandCooldowns {
  constructor(cooldowns = {}, { now = () => Date.now(), maxEntries = 10_000 } = {}) {
    this.cooldowns = new Map(Object.entries(cooldowns)
      .filter(([, duration]) => Number.isSafeInteger(duration) && duration > 0));
    this.now = now;
    this.maxEntries = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : 10_000;
    this.entries = new Map();
  }

  check(command, userId) {
    const duration = this.cooldowns.get(command) || 0;
    if (!duration || typeof userId !== 'string' || !userId) return 0;

    const now = this.now();
    const key = `${command}:${userId}`;
    const nextAllowedAt = this.entries.get(key) || 0;
    if (nextAllowedAt > now) return nextAllowedAt - now;

    this.entries.delete(key);
    this.entries.set(key, now + duration);

    if (this.entries.size > this.maxEntries) {
      for (const [entryKey, expiry] of this.entries) {
        if (expiry <= now) this.entries.delete(entryKey);
      }
      while (this.entries.size > this.maxEntries) {
        this.entries.delete(this.entries.keys().next().value);
      }
    }
    return 0;
  }
}

module.exports = { CommandCooldowns };
