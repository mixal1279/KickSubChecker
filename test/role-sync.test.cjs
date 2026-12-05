'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveSubscriptionStatus,
  decideRoleAction,
  isStatusStillCurrent,
  isSameLinkedAccount,
  isUnknownGuildError,
  isUnknownRoleError,
  isUnknownGuildMemberError,
  isTransientDiscordError,
  isTransientWorkerError,
  isFatalDiscordError,
  isFatalWorkerError,
  getTransientSyncFailure,
  getFatalSyncFailure,
  applyRoleMutation,
} = require('../role-sync.cjs');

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

test('świeże powiązanie z tym samym Kick ID potwierdza snapshot', () => {
  assert.equal(isSameLinkedAccount(
    { username: 'oldname', kick_user_id: '12345' },
    { username: 'newname', kick_user_id: '12345' },
  ), true);
});

test('zmiana Kick ID unieważnia wynik sprawdzenia starego konta', () => {
  assert.equal(isSameLinkedAccount(
    { username: 'konto-a', kick_user_id: '12345' },
    { username: 'konto-b', kick_user_id: '67890' },
  ), false);
});

test('brak lub usunięcie świeżego powiązania działa fail-closed', () => {
  const snapshot = { username: 'konto-a', kick_user_id: '12345' };
  assert.equal(isSameLinkedAccount(snapshot, null), false);
  assert.equal(isSameLinkedAccount(snapshot, {}), false);
  assert.equal(isSameLinkedAccount(snapshot, { username: 'konto-a', kick_user_id: null }), false);
});

test('legacy linki bez ID porównują nick bez uwzględniania wielkości liter', () => {
  assert.equal(isSameLinkedAccount(
    { username: 'Czituch' },
    { username: 'czituch' },
  ), true);
  assert.equal(isSameLinkedAccount(
    { username: 'Czituch' },
    { username: 'inne-konto' },
  ), false);
});

test('pojawienie się tylko jednego Kick ID nie jest uznawane za to samo konto', () => {
  assert.equal(isSameLinkedAccount(
    { username: 'konto-a' },
    { username: 'konto-a', kick_user_id: '12345' },
  ), false);
});


test('brak skonfigurowanego serwera i roli jest odróżniany od awarii REST', () => {
  assert.equal(isUnknownGuildError({ code: 10004 }), true);
  assert.equal(isUnknownGuildError({ rawError: { code: 10004 } }), true);
  assert.equal(isUnknownGuildError({ status: 404 }), false);
  assert.equal(isUnknownRoleError({ code: 10011 }), true);
  assert.equal(isUnknownRoleError({ rawError: { code: 10011 } }), true);
  assert.equal(isUnknownRoleError({ status: 503 }), false);
  assert.equal(isUnknownRoleError({ code: 50013 }), false);
});

test('brak członka na serwerze jest odróżniany od błędu API Discorda', () => {
  assert.equal(isUnknownGuildMemberError({ code: 10007 }), true);
  assert.equal(isUnknownGuildMemberError({ rawError: { code: 10007 } }), true);
  assert.equal(isUnknownGuildMemberError({ code: 500 }), false);
  assert.equal(isUnknownGuildMemberError({ status: 404 }), false);
  assert.equal(isUnknownGuildMemberError(new Error('network timeout')), false);
});


test('świeży status subskrypcji musi potwierdzić nadanie i odebranie roli', () => {
  assert.equal(isStatusStillCurrent('add', 'active'), true);
  assert.equal(isStatusStillCurrent('add', 'inactive'), false);
  assert.equal(isStatusStillCurrent('add', 'unknown'), false);
  assert.equal(isStatusStillCurrent('remove', 'inactive'), true);
  assert.equal(isStatusStillCurrent('remove', 'active'), false);
  assert.equal(isStatusStillCurrent('remove', 'unknown'), false);
  assert.equal(isStatusStillCurrent('none', 'active'), false);
});

test('przejściowe awarie Discorda zatrzymują synchronizację zamiast masowo ponawiać żądania', () => {
  for (const error of [
    { status: 408 }, { status: 425 }, { status: 503 }, { statusCode: 502 }, { status: 429 },
    { code: 'ECONNRESET' }, { cause: { code: 'ETIMEDOUT' } },
    { name: 'AbortError' }, { name: 'FetchError' },
  ]) assert.equal(isTransientDiscordError(error), true);
  for (const error of [
    { code: 10007 }, { code: 50013 }, { status: 403 },
    new Error('Worker returned HTTP 503'),
  ]) assert.equal(isTransientDiscordError(error), false);
});


test('przejściowe awarie Workera zatrzymują cykl synchronizacji', () => {
  for (const error of [
    { status: 408 }, { status: 425 }, { status: 429 }, { status: 503 },
    { code: 'ECONNRESET' }, { cause: { code: 'ETIMEDOUT' } },
    { name: 'AbortError' }, { name: 'FetchError' },
    new TypeError('fetch failed'), new TypeError('Network error'),
  ]) assert.equal(isTransientWorkerError(error), true);
  for (const error of [
    { status: 400 }, { status: 401 }, { status: 403 },
    new Error('Nieprawidłowy payload Workera'),
  ]) assert.equal(isTransientWorkerError(error), false);
});

test('awaria Workera nie jest ukrywana przez równoczesny brak członka na Discordzie', () => {
  const workerError = { status: 503, message: 'Worker unavailable' };
  const unknownMember = { code: 10007, message: 'Unknown Member' };
  const result = getTransientSyncFailure(
    { status: 'rejected', reason: workerError },
    { status: 'rejected', reason: unknownMember },
  );
  assert.equal(result.dependency, 'worker');
  assert.equal(result.error, workerError);
});

test('przejściowa awaria Discorda jest wykrywana mimo trwałego błędu Workera', () => {
  const discordError = { status: 429, message: 'Rate limited' };
  const result = getTransientSyncFailure(
    { status: 'rejected', reason: { status: 401 } },
    { status: 'rejected', reason: discordError },
  );
  assert.equal(result.dependency, 'discord');
  assert.equal(result.error, discordError);
});

test('brak błędów lub wyłącznie trwałe błędy nie są klasyfikowane jako awaria przejściowa', () => {
  assert.equal(getTransientSyncFailure({ status: 'fulfilled' }, { status: 'fulfilled' }), null);
  assert.equal(getTransientSyncFailure(
    { status: 'rejected', reason: { status: 401 } },
    { status: 'rejected', reason: { code: 10007 } },
  ), null);
});


test('błędy autoryzacji Workera i Discorda są traktowane jako fatalne', () => {
  for (const error of [{ status: 401 }, { status: 403 }, { statusCode: 401 }]) {
    assert.equal(isFatalWorkerError(error), true);
  }
  for (const error of [{ status: 403 }, { statusCode: 401 }, { code: 50001 }, { rawError: { code: 50013 } }]) {
    assert.equal(isFatalDiscordError(error), true);
  }
  assert.equal(isFatalWorkerError({ status: 503 }), false);
  assert.equal(isFatalDiscordError({ status: 429 }), false);
  assert.equal(isFatalDiscordError({ code: 10007 }), false);
});

test('fatalny błąd Workera nie jest ponawiany dla kolejnych kont', () => {
  const workerError = { status: 401, message: 'unauthorized' };
  const result = getFatalSyncFailure(
    { status: 'rejected', reason: workerError },
    { status: 'fulfilled', value: {} },
  );
  assert.equal(result.dependency, 'worker');
  assert.equal(result.error, workerError);
});

test('brak dostępu Discorda zatrzymuje synchronizację zamiast powtarzać fetch dla każdego konta', () => {
  const discordError = { status: 403, message: 'missing access' };
  const result = getFatalSyncFailure(
    { status: 'fulfilled', value: {} },
    { status: 'rejected', reason: discordError },
  );
  assert.equal(result.dependency, 'discord');
  assert.equal(result.error, discordError);
});


test('timeout po nadaniu roli jest uznawany za sukces, jeśli świeży REST potwierdzi rolę', async () => {
  let hasRole = false;
  const result = await applyRoleMutation({
    mutate: async () => {
      hasRole = true; // Discord zastosował zmianę, ale odpowiedź zaginęła.
      throw new TypeError('fetch failed');
    },
    fetchFreshMember: async () => ({ roles: { cache: { has: (id) => id === 'subscriber' && hasRole } } }),
    roleId: 'subscriber',
    desiredHasRole: true,
  });
  assert.equal(result.status, 'applied_after_timeout');
  assert.equal(hasRole, true);
});

test('timeout po odebraniu roli jest potwierdzany świeżym odczytem REST', async () => {
  let hasRole = true;
  const result = await applyRoleMutation({
    mutate: async () => {
      hasRole = false;
      const error = new Error('request timed out');
      error.status = 503;
      throw error;
    },
    fetchFreshMember: async () => ({ roles: { cache: { has: () => hasRole } } }),
    roleId: 'subscriber',
    desiredHasRole: false,
  });
  assert.equal(result.status, 'applied_after_timeout');
  assert.equal(hasRole, false);
});

test('timeout bez zastosowanej zmiany zatrzymuje synchronizację jako niepotwierdzony', async () => {
  const result = await applyRoleMutation({
    mutate: async () => { throw Object.assign(new Error('timeout'), { status: 504 }); },
    fetchFreshMember: async () => ({ roles: { cache: { has: () => false } } }),
    roleId: 'subscriber',
    desiredHasRole: true,
  });
  assert.equal(result.status, 'unconfirmed');
});

test('nieudany świeży odczyt po timeoutcie nie pozwala uznać zmiany za sukces', async () => {
  const verificationError = Object.assign(new Error('REST unavailable'), { status: 503 });
  const result = await applyRoleMutation({
    mutate: async () => { throw Object.assign(new Error('timeout'), { status: 504 }); },
    fetchFreshMember: async () => { throw verificationError; },
    roleId: 'subscriber',
    desiredHasRole: true,
  });
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.verificationError, verificationError);
});

test('pełny reconcile po restarcie nie powiela poprawnie zastosowanej zmiany roli', () => {
  // Po restarcie bot odczytuje faktyczny stan z Discord REST i wylicza brak operacji.
  assert.equal(decideRoleAction('active', true), 'none');
  assert.equal(decideRoleAction('inactive', false), 'none');
});
