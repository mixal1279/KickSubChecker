'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRoleSyncRunner } = require('../role-sync-runner.cjs');

function makeHarness({
  links = [{ discord_id: '12345678901234567', username: 'viewer', kick_user_id: '98765' }],
  statuses = [{ status: 'active' }, { status: 'active' }],
  initialRoles = [],
  workerFailure = null,
  mutationFailure = null,
  linksFailure = null,
  memberFailure = null,
  currentLink = null,
  linkPages = null,
  rolePermissions = [],
  unsafeRolePermissions = [],
} = {}) {
  const roleSet = new Set(initialRoles);
  const calls = { checks: 0, worker: [], memberFetches: 0, adds: 0, removes: 0 };
  const role = { id: 'subscriber-role', name: 'Subscriber', managed: false, position: 2, permissions: { has: (flag) => rolePermissions.includes(flag) } };
  const member = {
    roles: {
      cache: { has: (id) => roleSet.has(id) },
      add: async () => { if (mutationFailure) throw mutationFailure; calls.adds++; roleSet.add(role.id); },
      remove: async () => { if (mutationFailure) throw mutationFailure; calls.removes++; roleSet.delete(role.id); },
    },
  };
  const guild = {
    roles: { fetch: async () => role },
    members: {
      fetchMe: async () => ({
        permissions: { has: () => true },
        roles: { highest: { position: 10, name: 'Bot' } },
      }),
      fetch: async () => {
        calls.memberFetches++;
        if (memberFailure) throw memberFailure;
        return member;
      },
    },
  };
  const client = { guilds: { fetch: async () => guild } };
  const workerRequest = async (route) => {
    calls.worker.push(route);
    if (route === '/api/role-grants/reconcile') {
      throw Object.assign(new Error('Not found'), { status: 404 });
    }
    if (route.startsWith('/api/links')) {
      if (linksFailure) throw linksFailure;
      const url = new URL(route, 'https://worker.test');
      const cursor = url.searchParams.get('cursor') || '';
      if (linkPages) return linkPages[cursor] || { links: [], next_cursor: null };
      return { links, next_cursor: null };
    }
    if (route.startsWith('/api/link?discord_id=')) {
      if (typeof currentLink === 'function') return currentLink(calls.checks);
      return currentLink || links.find((item) => item.discord_id === decodeURIComponent(route.split('=')[1])) || null;
    }
    throw new Error(`Unexpected Worker route: ${route}`);
  };
  const checkSub = async () => {
    const current = statuses[Math.min(calls.checks, statuses.length - 1)];
    calls.checks++;
    if (workerFailure && calls.checks === 1) throw workerFailure;
    if (current instanceof Error) throw current;
    return current;
  };
  const run = createRoleSyncRunner({
    client,
    loadConfig: () => ({ guildId: 'guild-1', roleId: role.id }),
    workerRequest,
    checkSub,
    manageRolesPermission: 32,
    unsafeRolePermissions,
  });
  return { run, calls, roleSet };
}

test('legacy sync blocks grants for a role with privileged permissions', async () => {
  const h = makeHarness({ rolePermissions: ['ADMIN'], unsafeRolePermissions: ['ADMIN'] });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.roleSet.has('subscriber-role'), false);
});

test('awaria listy powiązań jest raportowana jako awaria Workera, nie Discorda', async () => {
  const h = makeHarness({
    linksFailure: Object.assign(new Error('Worker links endpoint unavailable'), { status: 503 }),
  });
  const messages = [];
  const stats = await h.run((message) => messages.push(message));
  assert.equal(stats.errors, 1);
  assert.equal(stats.checked, 0);
  assert.ok(messages.some((message) => message.includes('Cloudflare Worker')));
  assert.equal(messages.some((message) => message.includes('Discord API')), false);
});

test('synchronizacja pobiera wszystkie strony powiązań bez pomijania kont', async () => {
  const first = [
    { discord_id: '12345678901234567', username: 'first', kick_user_id: '1' },
  ];
  const second = [
    { discord_id: '22345678901234567', username: 'second', kick_user_id: '2' },
  ];
  const h = makeHarness({
    linkPages: {
      '': { links: first, next_cursor: 'cursor-page-2' },
      'cursor-page-2': { links: second, next_cursor: null },
    },
  });
  const stats = await h.run(() => {});
  assert.equal(stats.checked, 2);
  assert.equal(h.calls.memberFetches, 2);
  assert.equal(h.calls.worker.filter((route) => route.startsWith('/api/links')).length, 2);
});

test('orkiestracja nadaje rolę po aktywnym statusie i ponownym potwierdzeniu konta', async () => {
  const h = makeHarness();
  const stats = await h.run(() => {});
  assert.deepEqual(stats, { checked: 1, added: 1, removed: 0, errors: 0 });
  assert.equal(h.roleSet.has('subscriber-role'), true);
  assert.equal(h.calls.checks, 2);
  assert.ok(h.calls.worker.some((route) => route === '/api/link?discord_id=12345678901234567'));
});

test('błąd 403 mutacji roli jest raportowany jako Discord, nie Worker', async () => {
  const h = makeHarness({
    mutationFailure: Object.assign(new Error('Missing Permissions'), { status: 403 }),
  });
  const messages = [];
  const stats = await h.run((message) => messages.push(message));
  assert.equal(stats.errors, 1);
  assert.equal(stats.added, 0);
  assert.ok(messages.some((message) => message.includes('Discord API jest niedostępne')));
  assert.equal(messages.some((message) => message.includes('Cloudflare Worker jest niedostępny')), false);
});

test('orkiestracja nie odbiera roli przy nieznanym statusie', async () => {
  const h = makeHarness({ initialRoles: ['subscriber-role'], statuses: [{ status: 'unknown' }] });
  const stats = await h.run(() => {});
  assert.deepEqual(stats, { checked: 1, added: 0, removed: 0, errors: 0 });
  assert.equal(h.calls.removes, 0);
  assert.equal(h.roleSet.has('subscriber-role'), true);
});

test('zmiana konta Kick przed mutacją blokuje nadanie roli', async () => {
  const h = makeHarness({
    currentLink: { discord_id: '12345678901234567', username: 'viewer', kick_user_id: '11111' },
  });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.roleSet.has('subscriber-role'), false);
});

test('status, który zmienił się przed mutacją, blokuje nadanie roli', async () => {
  const h = makeHarness({ statuses: [{ status: 'active' }, { status: 'inactive' }] });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.roleSet.has('subscriber-role'), false);
});

test('zmiana konta podczas ostatniego sprawdzenia subskrypcji blokuje nadanie roli', async () => {
  const h = makeHarness({
    currentLink: (checks) => checks >= 2
      ? { discord_id: '12345678901234567', username: 'viewer', kick_user_id: '11111' }
      : { discord_id: '12345678901234567', username: 'viewer', kick_user_id: '98765' },
  });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(h.calls.checks, 2);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.roleSet.has('subscriber-role'), false);
});

test('przejściowa awaria Workera zatrzymuje cały cykl bez prób kolejnych kont', async () => {
  const h = makeHarness({
    links: [
      { discord_id: '12345678901234567', username: 'first', kick_user_id: '1' },
      { discord_id: '22345678901234567', username: 'second', kick_user_id: '2' },
    ],
    workerFailure: Object.assign(new Error('Worker unavailable'), { status: 503 }),
  });
  const stats = await h.run(() => {});
  assert.equal(stats.errors, 1);
  assert.equal(stats.checked, 1);
  assert.equal(h.calls.checks, 1);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.calls.removes, 0);
});

test('awaria Workera nie jest ukrywana przez równoczesny Unknown Member Discorda', async () => {
  const h = makeHarness({
    memberFailure: Object.assign(new Error('Unknown Member'), { code: 10007 }),
    workerFailure: Object.assign(new Error('Worker unavailable'), { status: 503 }),
  });
  const logs = [];
  const stats = await h.run((line) => logs.push(line));
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.checks, 1);
  assert.ok(logs.some((line) => line.includes('Cloudflare Worker jest chwilowo niedostępny')));
});

test('brak uprawnienia Manage Roles blokuje legacy sync bez pobierania listy kont', async () => {
  let workerCalls = 0;
  let checkCalls = 0;
  const blocked = createRoleSyncRunner({
    client: { guilds: { fetch: async () => ({
      roles: { fetch: async () => ({ id: 'subscriber-role', name: 'Subscriber', managed: false, position: 2 }) },
      members: { fetchMe: async () => ({ permissions: { has: () => false }, roles: { highest: { position: 10, name: 'Bot' } } }) },
    }) } },
    loadConfig: () => ({ guildId: 'guild-1', roleId: 'subscriber-role' }),
    workerRequest: async () => { workerCalls++; throw new Error('Nie powinno zostać wywołane'); },
    checkSub: async () => { checkCalls++; throw new Error('Nie powinno zostać wywołane'); },
    manageRolesPermission: 32,
  });
  const stats = await blocked(() => {});
  assert.equal(stats.errors, 1);
  assert.equal(stats.checked, 0);
  assert.equal(workerCalls, 1); // wyłącznie POST /api/role-grants/reconcile
  assert.equal(checkCalls, 0);
});

test('równoległe wywołanie synchronizacji jest pomijane', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const role = { id: 'subscriber-role', name: 'Subscriber', managed: false, position: 2 };
  const member = {
    roles: {
      cache: { has: () => false },
      add: async () => {},
      remove: async () => {},
    },
  };
  const guild = {
    roles: { fetch: async () => role },
    members: {
      fetchMe: async () => ({
        permissions: { has: () => true },
        roles: { highest: { position: 10, name: 'Bot' } },
      }),
      fetch: async () => member,
    },
  };
  const delayed = createRoleSyncRunner({
    client: { guilds: { fetch: async () => { await gate; return guild; } } },
    loadConfig: () => ({ guildId: 'guild-1', roleId: role.id }),
    workerRequest: async () => ({ links: [] }),
    checkSub: async () => ({ status: 'active' }),
    manageRolesPermission: 32,
  });
  const first = delayed(() => {});
  const second = await delayed(() => {});
  assert.equal(second.skipped, true);
  release();
  await first;
});


function makeDurableQueueHarness({
  desiredState = 'grant',
  initialRoles = [],
  mutationError = null,
  memberError = null,
  linkedKickUserId = '98765',
  subscriptionStatus = 'active',
  subscriptionStatuses = null,
  subscriptionSubscribed = undefined,
  tasks = null,
  roleMissing = false,
  hasManageRoles = true,
  switchToGrantOnRevoke = false,
  rolePermissions = [],
  unsafeRolePermissions = [],
  onGuildFetch = null,
  heartbeatRenewed = true,
  releaseStaleReleased = true,
} = {}) {
  const roleSet = new Set(initialRoles);
  const calls = { routes: [], results: [], guilds: [], memberFetches: 0, adds: 0, removes: 0, checks: 0, heartbeats: 0 };
  let taskList = tasks || [{
    id: 11,
    broadcaster_id: '123456789',
    guild_id: '12345678901234567',
    discord_user_id: '22345678901234567',
    kick_user_id: '98765',
    role_id: '32345678901234567',
    desired_state: desiredState,
    status: desiredState === 'grant' ? 'pending_grant' : 'pending_revoke',
    operation_generation: 3,
    attempt_count: 0,
  }];
  const role = { id: '32345678901234567', name: 'Subscriber', managed: false, position: 2, permissions: { has: (flag) => rolePermissions.includes(flag) } };
  const member = {
    roles: {
      cache: { has: (id) => roleSet.has(id) },
      add: async () => {
        if (mutationError) {
          if (mutationError.applyBeforeThrow) roleSet.add(role.id);
          throw mutationError;
        }
        calls.adds++;
        roleSet.add(role.id);
      },
      remove: async () => {
        if (mutationError) {
          if (mutationError.applyBeforeThrow) roleSet.delete(role.id);
          throw mutationError;
        }
        calls.removes++;
        roleSet.delete(role.id);
        if (switchToGrantOnRevoke && taskList[0]?.desired_state === 'revoke') {
          taskList[0] = { ...taskList[0], desired_state: 'grant', status: 'pending_grant', operation_generation: taskList[0].operation_generation + 1 };
        }
      },
    },
  };
  const guildFor = (guildId) => ({
    roles: { fetch: async () => roleMissing ? null : role },
    members: {
      fetchMe: async () => ({
        permissions: { has: () => hasManageRoles },
        roles: { highest: { position: 10, name: 'Bot' } },
      }),
      fetch: async () => {
        calls.memberFetches++;
        if (memberError) throw memberError;
        return member;
      },
    },
  });
  const client = {
    guilds: {
      fetch: async (guildId) => {
        calls.guilds.push(guildId);
        if (onGuildFetch) await onGuildFetch();
        return guildFor(guildId);
      },
    },
  };
  const workerRequest = async (route, options = {}) => {
    calls.routes.push(route);
    if (route === '/api/role-grants/reconcile') return { reconciled: true, changed: 0 };
    if (route.startsWith('/api/role-grants?')) return { tasks: taskList, next_cursor: null };
    if (route === '/api/role-grants/claim') return { claimed: true, lease_token: 'abcdefghijklmnopqrstuvwx123456' };
    if (route === '/api/role-grants/heartbeat') {
      calls.heartbeats++;
      if (!heartbeatRenewed) throw Object.assign(new Error('lease lost'), { status: 409 });
      return { renewed: true };
    }
    if (route === '/api/role-grants/release-stale') {
      if (!releaseStaleReleased) throw Object.assign(new Error('not released'), { status: 409 });
      return { released: true };
    }
    if (route === '/api/role-grants/result') {
      const body = JSON.parse(options.body);
      calls.results.push(body);
      const current = taskList.find((task) => Number(task.id) === Number(body.id));
      if (!current || Number(current.operation_generation) !== Number(body.operation_generation)) {
        throw Object.assign(new Error('stale operation generation'), { status: 409 });
      }
      return { saved: true };
    }
    if (route.startsWith('/api/link?discord_id=')) {
      return { discord_user_id: '22345678901234567', kick_user_id: linkedKickUserId, username: 'viewer' };
    }
    throw new Error(`Unexpected durable Worker route: ${route}`);
  };
  const checkSub = async () => {
    const index = calls.checks++;
    const status = Array.isArray(subscriptionStatuses)
      ? subscriptionStatuses[Math.min(index, subscriptionStatuses.length - 1)]
      : subscriptionStatus;
    return { status, ...(subscriptionSubscribed === undefined ? {} : { subscribed: subscriptionSubscribed }) };
  };
  const run = createRoleSyncRunner({
    client, loadConfig: () => ({ guildId: null, roleId: null }),
    workerRequest, checkSub, manageRolesPermission: 32, unsafeRolePermissions,
  });
  return { run, calls, roleSet, tasks: () => taskList };
}

test('durable task renews its lease during long processing and stops heartbeat after completion', async () => {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  let heartbeatTick = null;
  let timerCleared = false;
  let entered;
  const reachedGuildFetch = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  global.setInterval = (callback, delay) => {
    assert.equal(delay, 20_000);
    heartbeatTick = callback;
    return { unref() {} };
  };
  global.clearInterval = () => { timerCleared = true; };
  try {
    const h = makeDurableQueueHarness({
      onGuildFetch: async () => { entered(); await gate; },
    });
    const running = h.run(() => {});
    await reachedGuildFetch;
    assert.equal(typeof heartbeatTick, 'function');
    heartbeatTick();
    await Promise.resolve();
    await Promise.resolve();
    release();
    const stats = await running;
    assert.equal(stats.added, 1);
    // 1 tick timera + 1 synchroniczne potwierdzenie lease tuż przed mutacją Discord.
    assert.equal(h.calls.heartbeats, 2);
    assert.equal(timerCleared, true);
  } finally {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  }
});

test('durable grant fails closed when subscriber role gains privileged permissions', async () => {
  const h = makeDurableQueueHarness({ rolePermissions: ['ADMIN'], unsafeRolePermissions: ['ADMIN'] });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.roleSet.has('32345678901234567'), false);
  assert.equal(h.calls.results.at(-1)?.status, 'failed');
});

test('durable revoke remains allowed when subscriber role has privileged permissions', async () => {
  const h = makeDurableQueueHarness({
    desiredState: 'revoke',
    initialRoles: ['32345678901234567'],
    rolePermissions: ['ADMIN'],
    unsafeRolePermissions: ['ADMIN'],
  });
  const stats = await h.run(() => {});
  assert.equal(stats.removed, 1);
  assert.equal(stats.errors, 0);
  assert.equal(h.calls.removes, 1);
  assert.equal(h.roleSet.has('32345678901234567'), false);
  assert.equal(h.calls.results.at(-1)?.status, 'revoked');
});

test('durable grant is claimed, checked against current identity, and confirmed by fresh REST', async () => {
  const h = makeDurableQueueHarness();
  const stats = await h.run(() => {});
  assert.deepEqual(stats, { checked: 1, added: 1, removed: 0, errors: 0 });
  assert.equal(h.roleSet.has('32345678901234567'), true);
  assert.equal(h.calls.results[0].status, 'granted');
  assert.equal(h.calls.memberFetches, 2);
  assert.equal(h.calls.checks, 2);
});

test('durable grant rejects unknown subscription status even if subscribed is true', async () => {
  const h = makeDurableQueueHarness({
    subscriptionStatus: 'unknown',
    subscriptionSubscribed: true,
  });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(stats.errors, 0);
  assert.equal(h.roleSet.has('32345678901234567'), false);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.calls.results[0].status, 'retry');
  assert.match(h.calls.results[0].last_error, /wiarygodnego statusu active/);
});

test('durable grant compensates when subscription becomes unknown after the role mutation', async () => {
  const h = makeDurableQueueHarness({
    subscriptionStatuses: ['active', 'unknown'],
    subscriptionSubscribed: true,
  });
  const stats = await h.run(() => {});
  assert.equal(h.calls.checks, 2);
  assert.equal(h.calls.adds, 1);
  assert.equal(h.calls.removes, 1);
  assert.equal(h.roleSet.has('32345678901234567'), false);
  assert.equal(h.calls.results[0].status, 'retry');
  assert.match(h.calls.results[0].last_error, /Stan konta zmienił się podczas nadawania/);
});

test('durable revoke processes orphaned role without requiring a current account link', async () => {
  const h = makeDurableQueueHarness({ desiredState: 'revoke', initialRoles: ['32345678901234567'] });
  const stats = await h.run(() => {});
  assert.deepEqual(stats, { checked: 1, added: 0, removed: 1, errors: 0 });
  assert.equal(h.roleSet.has('32345678901234567'), false);
  assert.equal(h.calls.checks, 0);
  assert.equal(h.calls.results[0].status, 'revoked');
});

test('timeout after revoke is accepted only when fresh REST confirms role absence', async () => {
  const h = makeDurableQueueHarness({
    desiredState: 'revoke',
    initialRoles: ['32345678901234567'],
    mutationError: Object.assign(new Error('request timeout'), { status: 503, applyBeforeThrow: true }),
  });
  const stats = await h.run(() => {});
  assert.equal(stats.removed, 1);
  assert.equal(stats.errors, 0);
  assert.equal(h.calls.results[0].status, 'revoked');
});

test('timeout after grant is accepted only when fresh REST confirms role presence', async () => {
  const h = makeDurableQueueHarness({
    mutationError: Object.assign(new Error('request timeout'), { status: 503, applyBeforeThrow: true }),
  });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 1);
  assert.equal(stats.errors, 0);
  assert.equal(h.calls.results[0].status, 'granted');
});

test('stale grant identity is not mutated and is sent back for reconcile', async () => {
  const h = makeDurableQueueHarness({ linkedKickUserId: '11111' });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(h.calls.adds, 0);
  assert.ok(h.calls.routes.filter((route) => route === '/api/role-grants/reconcile').length >= 2);
  assert.equal(h.calls.results[0].status, 'retry');
});

test('429 mutation failure is persisted as retry instead of success', async () => {
  const h = makeDurableQueueHarness({
    mutationError: Object.assign(new Error('rate limited'), { status: 429, retryAfter: 1500 }),
  });
  const stats = await h.run(() => {});
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.results[0].status, 'retry');
  assert.ok(h.calls.results[0].next_retry_at_ms > Date.now());
  assert.equal(h.calls.results[0].lease_hold_ms, 0);
});

test('403 mutation failure is persisted as terminal failed state', async () => {
  const h = makeDurableQueueHarness({
    mutationError: Object.assign(new Error('Missing Permissions'), { status: 403 }),
  });
  const stats = await h.run(() => {});
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.results[0].status, 'failed');
});

test('unknown member on revoke is treated as absent role, while grant is delayed', async () => {
  const absent = Object.assign(new Error('Unknown Member'), { code: 10007 });
  const revoke = makeDurableQueueHarness({ desiredState: 'revoke', memberError: absent });
  const revokeStats = await revoke.run(() => {});
  assert.equal(revokeStats.errors, 0);
  assert.equal(revoke.calls.results[0].status, 'revoked');

  const grant = makeDurableQueueHarness({ memberError: absent });
  const grantStats = await grant.run(() => {});
  assert.equal(grantStats.errors, 0);
  assert.equal(grant.calls.results[0].status, 'retry');
});

test('durable queue processes tasks across multiple guilds sequentially', async () => {
  const tasks = [
    { id: 1, guild_id: '12345678901234567', discord_user_id: '22345678901234567', kick_user_id: '98765', role_id: '32345678901234567', desired_state: 'revoke', operation_generation: 1, attempt_count: 0 },
    { id: 2, guild_id: '42345678901234567', discord_user_id: '22345678901234567', kick_user_id: '98765', role_id: '52345678901234567', desired_state: 'revoke', operation_generation: 1, attempt_count: 0 },
  ];
  const h = makeDurableQueueHarness({ desiredState: 'revoke', initialRoles: ['32345678901234567'], tasks });
  const stats = await h.run(() => {});
  assert.equal(stats.checked, 2);
  assert.deepEqual(h.calls.guilds, ['12345678901234567', '42345678901234567']);
  assert.equal(h.calls.results.length, 2);
});


test('stale revoke is reconciled immediately when a newer grant wins during Discord REST', async () => {
  const h = makeDurableQueueHarness({
    desiredState: 'revoke',
    initialRoles: ['32345678901234567'],
    switchToGrantOnRevoke: true,
  });
  const stats = await h.run(() => {});
  assert.deepEqual(stats, { checked: 2, added: 1, removed: 1, errors: 0 });
  assert.equal(h.roleSet.has('32345678901234567'), true);
  assert.equal(h.tasks()[0].desired_state, 'grant');
  assert.equal(h.tasks()[0].operation_generation, 4);
  assert.deepEqual(h.calls.results.map((result) => result.status), ['revoked', 'granted']);
  assert.ok(h.calls.routes.filter((route) => route === '/api/role-grants/reconcile').length >= 3);
});

test('503 during revoke is retried and never reported as a successful removal', async () => {
  const h = makeDurableQueueHarness({
    desiredState: 'revoke',
    initialRoles: ['32345678901234567'],
    mutationError: Object.assign(new Error('Discord unavailable'), { status: 503 }),
  });
  const stats = await h.run(() => {});
  assert.equal(stats.errors, 1);
  assert.equal(h.roleSet.has('32345678901234567'), true);
  assert.equal(h.calls.results[0].status, 'retry');
  assert.ok(h.calls.results[0].next_retry_at_ms > Date.now());
  assert.equal(h.calls.results[0].lease_hold_ms, 120000);
});

test('deleted Discord role is terminally failed instead of retried forever', async () => {
  const h = makeDurableQueueHarness({ roleMissing: true });
  const stats = await h.run(() => {});
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.results[0].status, 'failed');
});

test('grant already present in fresh Discord state is idempotent', async () => {
  const h = makeDurableQueueHarness({ initialRoles: ['32345678901234567'] });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.calls.results[0].status, 'granted');
});

test('new bot process recovers pending work from the Worker queue after restart', async () => {
  const h = makeDurableQueueHarness({ desiredState: 'revoke', initialRoles: ['32345678901234567'] });
  const stats = await h.run(() => {});
  assert.equal(stats.removed, 1);
  assert.ok(h.calls.routes.some((route) => route.startsWith('/api/role-grants?')));
});

test('missing Manage Roles permission prevents mutation and records terminal failure', async () => {
  const h = makeDurableQueueHarness({ hasManageRoles: false });
  const stats = await h.run(() => {});
  assert.equal(stats.errors, 1);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.calls.results[0].status, 'failed');
});

test('stary worker bez ważnego lease nie wykonuje mutacji Discord (zamrożony proces)', async () => {
  const h = makeDurableQueueHarness({ heartbeatRenewed: false });
  await h.run(() => {});
  assert.equal(h.calls.adds, 0, 'grant nie może zostać zaaplikowany po utracie lease');
  assert.equal(h.roleSet.has('32345678901234567'), false);
  assert.ok(h.calls.heartbeats >= 1, 'lease musi być potwierdzone po stronie Workera przed REST');
  assert.equal(h.calls.results.some((result) => result.status === 'granted'), false);
});

test('revoke również wymaga potwierdzenia lease przed usunięciem roli', async () => {
  const h = makeDurableQueueHarness({
    desiredState: 'revoke', initialRoles: ['32345678901234567'], heartbeatRenewed: false,
  });
  await h.run(() => {});
  assert.equal(h.calls.removes, 0);
  assert.equal(h.roleSet.has('32345678901234567'), true);
});

test('utrata lease zwalnia przestarzały lease, by nowsza generacja revoke ruszyła od razu', async () => {
  const h = makeDurableQueueHarness({ heartbeatRenewed: false });
  await h.run(() => {});
  assert.ok(h.calls.routes.includes('/api/role-grants/release-stale'));
  assert.ok(h.calls.routes.filter((route) => route.startsWith('/api/role-grants?')).length >= 2,
    'kolejka musi zostać odczytana ponownie po utracie lease');
});

test('revoke z błędem 403 (brak uprawnień bota) jest ponawiany, nie kończy się terminalnie jako failed', async () => {
  const h = makeDurableQueueHarness({
    desiredState: 'revoke',
    initialRoles: ['32345678901234567'],
    mutationError: Object.assign(new Error('Missing Permissions'), { status: 403 }),
  });
  await h.run(() => {});
  assert.equal(h.calls.results.some((result) => result.status === 'failed'), false);
  assert.equal(h.calls.results[0].status, 'retry');
  assert.ok(h.calls.results[0].next_retry_at_ms >= Date.now() + 4 * 60_000);
});

test('revoke bez uprawnienia Manage Roles u bota jest ponawiany, a rola nie jest uznana za odebraną', async () => {
  const h = makeDurableQueueHarness({
    desiredState: 'revoke', initialRoles: ['32345678901234567'], hasManageRoles: false,
  });
  await h.run(() => {});
  assert.equal(h.calls.results[0].status, 'retry');
  assert.equal(h.roleSet.has('32345678901234567'), true);
});
