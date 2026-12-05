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

function isStatusStillCurrent(action, latestStatus) {
  if (action === 'add') return latestStatus === 'active';
  if (action === 'remove') return latestStatus === 'inactive';
  return false;
}

// A role decision is valid only for the Kick account that was checked.
// If either snapshot has an ID, both IDs must match; username is only a
// fallback for legacy links that have no ID in either snapshot.
function isTransientDiscordError(error) {
  if (!error || typeof error !== 'object') return false;
  const status = Number(error.status ?? error.statusCode ?? error.httpStatus);
  if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
  if (error.name === 'AbortError' || error.name === 'FetchError') return true;
  if (error.name === 'TypeError' && /fetch failed|network error|failed to fetch/i.test(String(error.message || ''))) return true;
  const codes = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED',
    'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  ]);
  return codes.has(String(error.code || '')) || codes.has(String(error.cause?.code || ''));
}

function isTransientWorkerError(error) {
  if (!error || typeof error !== 'object') return false;
  const status = Number(error.status ?? error.statusCode ?? error.httpStatus);
  if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
  if (error.name === 'AbortError' || error.name === 'FetchError') return true;
  if (error.name === 'TypeError' && /fetch failed|network error|failed to fetch/i.test(String(error.message || ''))) return true;
  const codes = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED',
    'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  ]);
  return codes.has(String(error.code || '')) || codes.has(String(error.cause?.code || ''));
}

async function applyRoleMutation({ mutate, fetchFreshMember, roleId, desiredHasRole }) {
  try {
    await mutate();
    return { status: 'applied' };
  } catch (error) {
    // Discord can apply the mutation while its response is lost. Verify via a
    // fresh REST read before deciding whether the next full reconcile must retry.
    if (!isTransientDiscordError(error)) throw error;
    try {
      const member = await fetchFreshMember();
      const hasRole = Boolean(member?.roles?.cache?.has(roleId));
      if (hasRole === desiredHasRole) {
        return { status: 'applied_after_timeout', member, error };
      }
      return { status: 'unconfirmed', member, error };
    } catch (verificationError) {
      return { status: 'unconfirmed', error, verificationError };
    }
  }
}

function isFatalWorkerError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.httpStatus);
  return status === 401 || status === 403;
}

function isFatalDiscordError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.httpStatus);
  const code = Number(error?.code ?? error?.rawError?.code);
  return status === 401 || status === 403 || code === 50001 || code === 50013;
}

function getTransientSyncFailure(dataResult, memberResult) {
  if (dataResult?.status === 'rejected' && isTransientWorkerError(dataResult.reason)) {
    return { dependency: 'worker', error: dataResult.reason };
  }
  if (memberResult?.status === 'rejected' && isTransientDiscordError(memberResult.reason)) {
    return { dependency: 'discord', error: memberResult.reason };
  }
  return null;
}

function getFatalSyncFailure(dataResult, memberResult) {
  if (dataResult?.status === 'rejected' && isFatalWorkerError(dataResult.reason)) {
    return { dependency: 'worker', error: dataResult.reason };
  }
  if (memberResult?.status === 'rejected' && isFatalDiscordError(memberResult.reason)) {
    return { dependency: 'discord', error: memberResult.reason };
  }
  return null;
}

function isUnknownGuildError(error) {
  const code = Number(error?.code ?? error?.rawError?.code);
  return code === 10004; // Discord API: Unknown Guild.
}

function isUnknownRoleError(error) {
  const code = Number(error?.code ?? error?.rawError?.code);
  return code === 10011; // Discord API: Unknown Role.
}

function isUnknownGuildMemberError(error) {
  const code = Number(error?.code ?? error?.rawError?.code);
  return code === 10007; // Discord API: Unknown Member (user left the guild).
}

function isSameLinkedAccount(snapshot, current) {
  if (!snapshot || typeof snapshot !== 'object' || !current || typeof current !== 'object') return false;

  const snapshotId = String(snapshot.kick_user_id || '').trim();
  const currentId = String(current.kick_user_id || '').trim();
  if (snapshotId || currentId) return Boolean(snapshotId && currentId && snapshotId === currentId);

  const snapshotUsername = String(snapshot.username || '').trim().toLowerCase();
  const currentUsername = String(current.username || '').trim().toLowerCase();
  return Boolean(snapshotUsername && currentUsername && snapshotUsername === currentUsername);
}

module.exports = { resolveSubscriptionStatus, decideRoleAction, isStatusStillCurrent, isSameLinkedAccount, isUnknownGuildError, isUnknownRoleError, isUnknownGuildMemberError, isTransientDiscordError, isTransientWorkerError, isFatalDiscordError, isFatalWorkerError, getTransientSyncFailure, getFatalSyncFailure, applyRoleMutation };
