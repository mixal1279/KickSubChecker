'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  actorCanConfigureRole,
  hasUnsafeSubscriberRolePermissions,
} = require('../discord-role-policy.cjs');

test('actor with Manage Roles may configure only a role below their highest role', () => {
  assert.equal(actorCanConfigureRole({
    actorId: 'actor', guildOwnerId: 'owner', rolePosition: 3, actorHighestRolePosition: 4,
  }), true);
  assert.equal(actorCanConfigureRole({
    actorId: 'actor', guildOwnerId: 'owner', rolePosition: 4, actorHighestRolePosition: 4,
  }), false);
  assert.equal(actorCanConfigureRole({
    actorId: 'actor', guildOwnerId: 'owner', rolePosition: 5, actorHighestRolePosition: 4,
  }), false);
});

test('server owner bypasses role hierarchy but not bot hierarchy', () => {
  assert.equal(actorCanConfigureRole({
    actorId: 'owner', guildOwnerId: 'owner', rolePosition: 99, actorHighestRolePosition: 0,
  }), true);
});

test('subscriber roles with forbidden permissions are rejected', () => {
  const role = { permissions: { has: (flag) => flag === 'ADMIN' } };
  assert.equal(hasUnsafeSubscriberRolePermissions(role, ['ADMIN', 'MANAGE_ROLES']), true);
  assert.equal(hasUnsafeSubscriberRolePermissions(role, ['SEND_MESSAGES']), false);
});

test('subscriber roles cannot grant invite, mass-mention, or guild-expression management powers', () => {
  const forbidden = new Set(['CREATE_INVITE', 'MENTION_EVERYONE', 'MANAGE_EXPRESSIONS', 'CREATE_EXPRESSIONS']);
  const role = { permissions: { has: (flag) => forbidden.has(flag) } };
  for (const flag of forbidden) {
    assert.equal(hasUnsafeSubscriberRolePermissions(role, [flag]), true);
  }
});

test('permission verification fails closed when the role permission set is unavailable', () => {
  assert.equal(hasUnsafeSubscriberRolePermissions({}, ['ADMIN']), true);
  assert.equal(hasUnsafeSubscriberRolePermissions({ permissions: { has: () => false } }, []), false);
});
