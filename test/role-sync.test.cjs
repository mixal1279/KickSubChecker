'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSubscriptionStatus, decideRoleAction } = require('../role-sync.cjs');

test('jawny status active nadaje rolę tylko gdy jej brakuje', () => {
  assert.equal(resolveSubscriptionStatus({ status: 'active', subscribed: true }), 'active');
  assert.equal(decideRoleAction('active', false), 'add');
  assert.equal(decideRoleAction('active', true), 'none');
});

test('jawny status inactive odbiera rolę tylko gdy użytkownik ją ma', () => {
  assert.equal(resolveSubscriptionStatus({ status: 'inactive', subscribed: false }), 'inactive');
  assert.equal(decideRoleAction('inactive', true), 'remove');
  assert.equal(decideRoleAction('inactive', false), 'none');
});

test('brak statusu i subscribed=false pozostają unknown i nigdy nie odbierają roli', () => {
  const status = resolveSubscriptionStatus({ subscribed: false });
  assert.equal(status, 'unknown');
  assert.equal(decideRoleAction(status, true), 'none');
});

test('brak rekordu, błędny payload i nieznany status pozostają unknown', () => {
  for (const payload of [null, undefined, [], 'inactive', {}, { status: 'expired' }]) {
    const status = resolveSubscriptionStatus(payload);
    assert.equal(status, 'unknown');
    assert.equal(decideRoleAction(status, true), 'none');
  }
});

test('starsza odpowiedź subscribed=true nadal może nadać rolę', () => {
  const status = resolveSubscriptionStatus({ subscribed: true });
  assert.equal(status, 'active');
  assert.equal(decideRoleAction(status, false), 'add');
});
