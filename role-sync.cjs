'use strict';

function resolveSubscriptionStatus(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'unknown';
  if (data.status === 'active' || data.status === 'inactive') return data.status;
  // Older Worker responses may expose only subscribed=true. A false value
  // without an explicit status is not strong enough to revoke a Discord role.
  return data.subscribed === true ? 'active' : 'unknown';
}

function decideRoleAction(status, hasRole) {
  if (status === 'active' && !hasRole) return 'add';
  if (status === 'inactive' && hasRole) return 'remove';
  return 'none';
}

module.exports = { resolveSubscriptionStatus, decideRoleAction };
