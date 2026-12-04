'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRoleGrantReconciler } = require('../role-grant-reconciler.cjs');

const grantId = '123e4567-e89b-12d3-a456-426614174000';
const leaseToken = '223e4567-e89b-12d3-a456-426614174000';
const baseJob = (status) => ({
  grant_id: grantId, lease_token: leaseToken, guild_id: '12345678901234567',
  discord_user_id: '22345678901234567', kick_user_id: '33445566778899001',
  role_id: '44556677889900112', status, attempt_count: 1,
});

function harness({ job = null, links = [{ discord_id: '22345678901234567', username: 'viewer', kick_user_id: '33445566778899001' }], initialRoles = [], addError = null, memberError = null, removeError = null, completeGrantedError = null, config = { guildId: '12345678901234567', roleId: '44556677889900112' } } = {}) {
  const roles = new Set(initialRoles);
  const calls = [];
  let claimed = false;
  const member = {
    roles: {
      cache: { has: (id) => roles.has(id) },
      add: async (id) => {
        calls.push(['add', id]);
        if (addError) {
          if (addError.applyBeforeThrow) roles.add(id);
          throw addError.error || new Error('add failed');
        }
        roles.add(id);
      },
      remove: async (id) => {
        calls.push(['remove', id]);
        if (removeError) {
          if (removeError.applyBeforeThrow) roles.delete(id);
          throw removeError.error || removeError;
        }
        roles.delete(id);
      },
    },
  };
  const guild = {
    roles: { fetch: async (id) => ({ id, managed: false, position: 1, name: 'Subscriber' }) },
    members: {
      fetchMe: async () => ({
        permissions: { has: () => true },
        roles: { highest: { position: 10, name: 'Bot' } },
      }),
      fetch: async () => {
        if (memberError) throw memberError;
        return member;
      },
    },
  };
  const client = { guilds: { fetch: async () => guild } };
  const workerRequest = async (route, options = {}) => {
    calls.push(['worker', route, options.method || 'GET']);
    if (route.startsWith('/api/links?')) {
      return { links, next_cursor: null };
    }
    if (route === '/api/role-grants/ensure') return { success: true, created: true };
    if (route === '/api/role-grants/prepare') return { success: true, scheduled_revocations: 0 };
    if (route === '/api/role-grants/claim') {
      if (claimed || !job) return { job: null };
      claimed = true;
      return { job };
    }
    if (route.endsWith('/complete')) {
      const body = JSON.parse(options.body);
      calls.push(['complete', body.action, body.retry_after_ms]);
      if (body.action === 'granted' && completeGrantedError) throw completeGrantedError;
      return { success: true, grant: { status: body.action === 'granted' ? 'active' : body.action } };
    }
    throw new Error(`Unexpected Worker route: ${route}`);
  };
  const reconcile = createRoleGrantReconciler({
    client, loadConfig: () => config,
    workerRequest,
    manageRolesPermission: 'ManageRoles',
  });
  return { reconcile, roles, calls };
}

test('aktywna subskrypcja tworzy intent w Workerze przed pobraniem zadań', async () => {
  const h = harness();
  const stats = await h.reconcile(() => {});
  assert.equal(stats.checked, 1);
  assert.ok(h.calls.some(([kind, route]) => kind === 'worker' && route === '/api/role-grants/ensure'));
  assert.ok(h.calls.some(([kind, route]) => kind === 'worker' && route === '/api/role-grants/prepare'));
});

test('pending_grant nie przejmuje istniejącej ręcznej roli', async () => {
  const h = harness({ job: baseJob('pending_grant'), initialRoles: ['44556677889900112'] });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), true);
  assert.equal(h.calls.some(([kind]) => kind === 'add' || kind === 'remove'), false);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'blocked'));
  assert.equal(stats.added, 0);
});

test('stary pending_grant nie nadaje roli po zmianie lokalnej konfiguracji', async () => {
  const job = { ...baseJob('pending_grant'), role_id: '55667788990011223' };
  const h = harness({ job });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('55667788990011223'), false);
  assert.equal(h.calls.some(([kind]) => kind === 'add'), false);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'retry'));
  assert.equal(stats.errors, 1);
});

test('pending_grant nadaje brakującą rolę i zatwierdza grant po świeżym odczycie', async () => {
  const h = harness({ job: baseJob('pending_grant') });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), true);
  assert.ok(h.calls.some(([kind]) => kind === 'add'));
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'granted'));
  assert.equal(stats.added, 1);
});

test('niejednoznaczny wynik add blokuje grant zamiast przypisywać własność', async () => {
  const h = harness({
    job: baseJob('pending_grant'),
    addError: { applyBeforeThrow: true, error: Object.assign(new Error('timeout'), { status: 504 }) },
  });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), true);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'blocked'));
  assert.equal(h.calls.some(([kind, action]) => kind === 'complete' && action === 'granted'), false);
  assert.equal(stats.added, 0);
});

test('pending_revoke usuwa wyłącznie rolę wskazaną przez ledger i potwierdza jej brak', async () => {
  const h = harness({ job: baseJob('pending_revoke'), initialRoles: ['44556677889900112', 'manual-other-role'] });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), false);
  assert.equal(h.roles.has('manual-other-role'), true);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'revoked'));
  assert.equal(stats.removed, 1);
});

test('błąd 429 przy odbieraniu pozostawia grant do ponowienia', async () => {
  const h = harness({
    job: baseJob('pending_revoke'),
    initialRoles: ['44556677889900112'],
    removeError: Object.assign(new Error('Rate limited'), { status: 429 }),
  });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), true);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'retry'));
  assert.equal(stats.removed, 0);
  assert.equal(stats.errors, 1);
});

test('Discord 429 respektuje retry_after z odpowiedzi API', async () => {
  const h = harness({
    job: baseJob('pending_revoke'),
    initialRoles: ['44556677889900112'],
    removeError: Object.assign(new Error('Rate limited'), {
      status: 429, retryAfter: 2_500,
    }),
  });
  const stats = await h.reconcile(() => {});
  const retryCall = h.calls.find(([kind, action]) => kind === 'complete' && action === 'retry');
  assert.ok(retryCall);
  assert.equal(retryCall[2], 2_750);
  assert.equal(stats.errors, 1);
});

test('Worker 503 respektuje przekazany Retry-After', async () => {
  const h = harness({
    job: baseJob('pending_revoke'),
    memberError: Object.assign(new Error('Worker unavailable'), {
      status: 503, retryAfter: 5_000,
    }),
  });
  const stats = await h.reconcile(() => {});
  const retryCall = h.calls.find(([kind, action]) => kind === 'complete' && action === 'retry');
  assert.ok(retryCall);
  assert.equal(retryCall[2], 5_250);
  assert.equal(stats.errors, 1);
});

test('timeout po skutecznym remove pozostawia rolę zdjętą i planuje bezpieczne ponowienie', async () => {
  const h = harness({
    job: baseJob('pending_revoke'),
    initialRoles: ['44556677889900112'],
    removeError: {
      applyBeforeThrow: true,
      error: Object.assign(new Error('Gateway timeout'), { status: 504 }),
    },
  });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), false);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'retry'));
  assert.equal(h.calls.some(([kind, action]) => kind === 'complete' && action === 'revoked'), false);
  assert.equal(stats.removed, 0);
  assert.equal(stats.errors, 1);
});

test('błąd 503 przy pobieraniu członka nie jest traktowany jako brak członka', async () => {
  const h = harness({
    job: baseJob('pending_revoke'),
    initialRoles: ['44556677889900112'],
    memberError: Object.assign(new Error('Discord unavailable'), { status: 503 }),
  });
  const stats = await h.reconcile(() => {});
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'retry'));
  assert.equal(h.calls.some(([kind, action]) => kind === 'complete' && action === 'revoked'), false);
  assert.equal(stats.removed, 0);
  assert.equal(stats.errors, 1);
});

test('timeout przy add bez roli na świeżym odczycie planuje retry', async () => {
  const h = harness({
    job: baseJob('pending_grant'),
    addError: { applyBeforeThrow: false, error: Object.assign(new Error('timeout'), { status: 504 }) },
  });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), false);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'retry'));
  assert.equal(stats.added, 0);
  assert.equal(stats.errors, 1);
});

test('brak członka Discord przy pending_revoke finalizuje usunięcie bez próby mutacji', async () => {
  const h = harness({
    job: baseJob('pending_revoke'),
    memberError: Object.assign(new Error('Unknown Member'), { code: 10007 }),
  });
  const stats = await h.reconcile(() => {});
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'revoked'));
  assert.equal(h.calls.some(([kind]) => kind === 'remove'), false);
  assert.equal(stats.removed, 1);
});


test('brak lokalnej konfiguracji nie blokuje odebrania roli potwierdzonej w ledgerze', async () => {
  const h = harness({
    job: baseJob('pending_revoke'),
    initialRoles: ['44556677889900112'],
    config: {},
  });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), false);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'revoked'));
  assert.equal(h.calls.some(([kind, route]) => kind === 'worker' && route.startsWith('/api/links?')), false);
  assert.equal(stats.removed, 1);
});

test('brak lokalnej konfiguracji nigdy nie pozwala na nowe nadanie roli', async () => {
  const h = harness({ job: baseJob('pending_grant'), config: {} });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), false);
  assert.equal(h.calls.some(([kind]) => kind === 'add'), false);
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'retry'));
  assert.equal(stats.added, 0);
});


test('awaria D1 po udanym Discord add nie powoduje automatycznego usunięcia roli', async () => {
  const h = harness({
    job: baseJob('pending_grant'),
    completeGrantedError: new Error('D1 finalization unavailable'),
  });
  const stats = await h.reconcile(() => {});
  assert.equal(h.roles.has('44556677889900112'), true);
  assert.ok(h.calls.some(([kind]) => kind === 'add'));
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'granted'));
  assert.ok(h.calls.some(([kind, action]) => kind === 'complete' && action === 'retry'));
  assert.equal(h.calls.some(([kind]) => kind === 'remove'), false);
  assert.equal(stats.added, 0);
  assert.equal(stats.errors, 1);
});


test('nieprawidłowe ID linku nie trafia do endpointu ensure', async () => {
  const h = harness({
    links: [{ discord_id: 'not-a-snowflake', username: 'viewer', kick_user_id: 'not-a-kick-id' }],
  });
  const stats = await h.reconcile(() => {});
  assert.equal(stats.checked, 0);
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.some(([kind, route]) => kind === 'worker' && route === '/api/role-grants/ensure'), false);
});
