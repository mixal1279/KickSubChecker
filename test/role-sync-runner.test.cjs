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
} = {}) {
  const roleSet = new Set(initialRoles);
  const calls = { checks: 0, worker: [], memberFetches: 0, adds: 0, removes: 0 };
  const role = { id: 'subscriber-role', name: 'Subscriber', managed: false, position: 2 };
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
  });
  return { run, calls, roleSet };
}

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

test('legacy runner nie nadaje nieśledzonej roli przed wdrożeniem ledgeru', async () => {
  const h = makeHarness();
  const stats = await h.run(() => {});
  assert.deepEqual(stats, { checked: 1, added: 0, removed: 0, errors: 0 });
  assert.equal(h.roleSet.has('subscriber-role'), false);
  assert.equal(h.calls.checks, 1);
});

test('legacy runner nigdy nie usuwa istniejącej roli przy inactive bez potwierdzonego ledgeru', async () => {
  const h = makeHarness({
    initialRoles: ['subscriber-role'],
    statuses: [{ status: 'inactive' }],
  });
  const messages = [];
  const stats = await h.run((message) => messages.push(message));
  assert.deepEqual(stats, { checked: 1, added: 0, removed: 0, errors: 0 });
  assert.equal(h.calls.removes, 0);
  assert.equal(h.roleSet.has('subscriber-role'), true);
  assert.ok(messages.some((message) => message.includes('trwały ledger ról nie jest jeszcze podłączony')));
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

test('legacy runner pozostaje fail-closed także przy zmianie konta Kick', async () => {
  const h = makeHarness({
    currentLink: { discord_id: '12345678901234567', username: 'viewer', kick_user_id: '11111' },
  });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.roleSet.has('subscriber-role'), false);
});

test('legacy runner nie wykonuje mutacji nawet gdy status zmienia się w trakcie cyklu', async () => {
  const h = makeHarness({ statuses: [{ status: 'active' }, { status: 'inactive' }] });
  const stats = await h.run(() => {});
  assert.equal(stats.added, 0);
  assert.equal(h.calls.adds, 0);
  assert.equal(h.roleSet.has('subscriber-role'), false);
});

test('legacy runner nie polega na snapshotach kont do zarządzania nieśledzoną rolą', async () => {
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

test('brak uprawnienia Manage Roles przerywa cykl przed pobraniem listy kont', async () => {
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
  assert.equal(workerCalls, 0);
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
