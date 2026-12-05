'use strict';

function actorCanConfigureRole({ actorId, guildOwnerId, rolePosition, actorHighestRolePosition }) {
  if (typeof actorId !== 'string' || !actorId) return false;
  if (typeof guildOwnerId === 'string' && actorId === guildOwnerId) return true;
  return Number.isFinite(rolePosition)
    && Number.isFinite(actorHighestRolePosition)
    && rolePosition < actorHighestRolePosition;
}

function hasUnsafeSubscriberRolePermissions(role, forbiddenPermissionFlags = []) {
  if (!Array.isArray(forbiddenPermissionFlags)) {
    throw new TypeError('forbiddenPermissionFlags musi być tablicą.');
  }
  if (forbiddenPermissionFlags.length === 0) return false;
  if (!role?.permissions || typeof role.permissions.has !== 'function') return true;
  return forbiddenPermissionFlags.some((flag) => role.permissions.has(flag));
}

module.exports = { actorCanConfigureRole, hasUnsafeSubscriberRolePermissions };
