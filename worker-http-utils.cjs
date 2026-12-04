 'use strict';

function getRetryAfterMs(response, body = {}) {
  const header = response?.headers?.get?.('Retry-After');
  if (typeof header === 'string' && header.trim()) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  }
  if (Number.isFinite(body?.retry_after_ms) && body.retry_after_ms >= 0) {
    return body.retry_after_ms;
  }
  if (Number.isFinite(body?.retry_after) && body.retry_after >= 0) {
    return body.retry_after * 1000;
  }
  return null;
}

module.exports = { getRetryAfterMs };
