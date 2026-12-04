'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getRetryAfterMs } = require('../worker-http-utils.cjs');

function responseWithRetryAfter(value) {
  return { headers: { get: (name) => name.toLowerCase() === 'retry-after' ? value : null } };
}

test('Retry-After header seconds are converted to milliseconds', () => {
  assert.equal(getRetryAfterMs(responseWithRetryAfter('2.5')), 2500);
});

test('Retry-After HTTP date is converted to a non-negative delay', () => {
  const date = new Date(Date.now() + 5000).toUTCString();
  const delay = getRetryAfterMs(responseWithRetryAfter(date));
  assert.ok(delay >= 0 && delay <= 5000);
});

test('Worker retry_after_ms body field has precedence over retry_after', () => {
  assert.equal(getRetryAfterMs(null, { retry_after_ms: 4200, retry_after: 9 }), 4200);
});

test('Worker retry_after body field is converted from seconds', () => {
  assert.equal(getRetryAfterMs(null, { retry_after: 3 }), 3000);
});

test('missing retry hint returns null', () => {
  assert.equal(getRetryAfterMs(responseWithRetryAfter(null), {}), null);
});
