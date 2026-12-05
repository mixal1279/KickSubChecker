// Etap 4: testy cyklu życia ról na PRAWDZIWYM SQL (migracje + d1-repository.js w SQLite)
// z prawdziwym runnerem. Discord i Kick są atrapami z możliwością wstrzykiwania awarii
// i współbieżnych zmian dokładnie w momencie wywołania Discord REST.
// Testy są pomijane tam, gdzie runtime nie ma node:sqlite (Node 18).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { utworzRepozytoriumD1 } from '../d1-repository.js';
import { zaladujSqlite, utworzSqliteD1 } from './sqlite-d1-shim.js';

const require = createRequire(import.meta.url);
const { createRoleSyncRunner } = require('../role-sync-runner.cjs');

const DatabaseSync = await zaladujSqlite();
const it = (name, fn) => test(name, { skip: DatabaseSync ? false : 'node:sqlite niedostępne' }, fn);

const BROADCASTER = '123456789';
const GUILD = '223456789012345678';
const ROLE_A = '323456789012345678';
const ROLE_B = '423456789012345679';
const DISCORD = '523456789012345678';
const ADMIN = '623456789012345678';
const KICK_A = '1001';
const KICK_B = '1002';
const HOUR = 3_600_000;

function utworzDiscord() {
  const held = new Set();
  const hooks = {};
  const calls = { adds: [], removes: [] };
  const role = (id) => ({ id, name: `rola-${id}`, managed: false, position: 2, permissions: { has: () => false } });
  const member = {
    roles: {
      cache: { has: (id) => held.has(id) },
      async add(r) {
        await hooks.beforeAdd?.(r.id);
        if (hooks.addError) throw hooks.addError;
        held.add(r.id); calls.adds.push(r.id);
        await hooks.afterAdd?.(r.id);
      },
      async remove(r) {
        await hooks.beforeRemove?.(r.id);
        if (hooks.removeError) throw hooks.removeError;
        held.delete(r.id); calls.removes.push(r.id);
        await hooks.afterRemove?.(r.id);
      },
    },
  };
  const guild = {
    roles: { fetch: async (id) => role(id) },
    members: {
      fetchMe: async () => ({ permissions: { has: () => true }, roles: { highest: { position: 10 } } }),
      fetch: async () => member,
    },
  };
  return { held, hooks, calls, client: { guilds: { fetch: async () => guild } } };
}

function utworzWorkera(repo) {
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  return async (route, options = {}) => {
    const url = new URL(route, 'https://worker.test');
    const body = options.body ? JSON.parse(options.body) : {};
    const lease = { broadcasterId: BROADCASTER, id: body.id, generation: body.operation_generation, leaseToken: body.lease_token };
    switch (url.pathname) {
      case '/api/role-grants/reconcile':
        return body.guild_id && body.discord_id
          ? repo.uzgodnijRoleSubskrybenta({ broadcasterId: BROADCASTER, guildId: body.guild_id, discordUserId: body.discord_id })
          : repo.uzgodnijRoleSubskrybentow({ broadcasterId: BROADCASTER });
      case '/api/role-grants': {
        const limit = Number(url.searchParams.get('limit'));
        const tasks = await repo.pobierzOczekujaceRole({ broadcasterId: BROADCASTER, limit, afterId: Number(url.searchParams.get('after_id')) });
        return { tasks, next_cursor: tasks.length === limit ? String(tasks[tasks.length - 1].id) : null };
      }
      case '/api/role-grants/claim': {
        const leaseToken = randomBytes(24).toString('base64url');
        const claimed = await repo.przejmijZadanieRoli({ ...lease, leaseToken, leaseMs: 60_000 });
        return claimed ? { claimed: true, lease_token: leaseToken } : { claimed: false };
      }
      case '/api/role-grants/heartbeat':
        if (!await repo.odnowLeaseZadaniaRoli({ ...lease, leaseMs: 60_000 })) fail(409, 'lease');
        return { renewed: true };
      case '/api/role-grants/release-stale': {
        const released = await repo.zwolnijStaleLeaseRoli(lease);
        if (!released) fail(409, 'not released');
        return { released: true };
      }
      case '/api/role-grants/result':
        if (!await repo.zakonczZadanieRoli({
          ...lease, status: body.status, lastError: body.last_error || null,
          nextRetryAtMs: body.next_retry_at_ms || 0, leaseHoldMs: body.lease_hold_ms || 0,
        })) fail(409, 'stale result');
        return { saved: true };
      case '/api/link': {
        const record = await repo.pobierzPowiazanie({ broadcasterId: BROADCASTER, discordUserId: url.searchParams.get('discord_id') });
        return { username: record?.kick_username || null, kick_user_id: record?.kick_user_id || null };
      }
      default: throw new Error(`Nieobsłużona trasa ${route}`);
    }
  };
}

async function utworzSwiat() {
  const db = utworzSqliteD1(DatabaseSync);
  const repo = utworzRepozytoriumD1(db);
  await repo.zapiszKanal({ broadcasterId: BROADCASTER, username: 'kanal' });
  await repo.ustawRole({ broadcasterId: BROADCASTER, guildId: GUILD, roleId: ROLE_A, actorId: ADMIN });
  const discord = utworzDiscord();
  const world = { db, repo, discord, kickDown: false };
  const runner = createRoleSyncRunner({
    client: discord.client,
    loadConfig: () => ({}),
    workerRequest: utworzWorkera(repo),
    checkSub: async (username, kickId) => {
      if (world.kickDown) throw Object.assign(new Error('Kick API 503'), { status: 503 });
      return repo.sprawdzSubskrypcje({ broadcasterId: BROADCASTER, kickUserId: kickId, kickUsername: username });
    },
    manageRolesPermission: 268435456n,
    unsafeRolePermissions: [],
  });
  world.run = () => runner(() => {});
  world.sub = (kickId, name, expiresAtMs, source = 'channel.subscription.new') =>
    repo.zapiszSubskrypcje({ broadcasterId: BROADCASTER, kickUserId: kickId, kickUsername: name, expiresAtMs, source });
  world.link = (kickId, name, discordUserId = DISCORD) =>
    repo.polaczKonto({ broadcasterId: BROADCASTER, discordUserId, kickUserId: kickId, kickUsername: name });
  world.unlink = (kickId, discordUserId = DISCORD) =>
    repo.odlaczKonto({ broadcasterId: BROADCASTER, discordUserId, expectedKickUserId: kickId });
  world.reconcile = () => repo.uzgodnijRoleSubskrybentow({ broadcasterId: BROADCASTER });
  world.rows = () => db.wiersze(
    'SELECT id, kick_user_id, role_id, status, desired_state, operation_generation, lease_token, lease_expires_at_ms FROM role_grants ORDER BY id');
  world.rowFor = (kickId, roleId = ROLE_A) => world.rows().find((r) => r.kick_user_id === kickId && r.role_id === roleId);
  // Symulacja upływu czasu: unieważnia lease i opóźnienia ponowień bez czekania.
  world.expireLeases = () => db.wykonaj('UPDATE role_grants SET lease_expires_at_ms = 1, next_retry_at_ms = 0 WHERE lease_expires_at_ms IS NOT NULL');
  world.expireSub = (kickId) => db.wykonaj('UPDATE subscriptions SET expires_at_ms = ? WHERE kick_user_id = ?', Date.now() - 1000, kickId);
  return world;
}

it('pełny cykl: subskrypcja → link → grant → wygaśnięcie → revoke', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  assert.equal(w.rowFor(KICK_A).status, 'pending_grant');

  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), true);
  assert.equal(w.rowFor(KICK_A).status, 'granted');

  w.expireSub(KICK_A);
  await w.reconcile();
  assert.equal(w.rowFor(KICK_A).desired_state, 'revoke');
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), false);
  assert.equal(w.rowFor(KICK_A).status, 'revoked');
  assert.ok(w.db.wiersze("SELECT 1 FROM audit_log WHERE action LIKE 'role_grant.%'").length > 0);
});

it('link bez aktywnej subskrypcji nie nadaje roli', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() - HOUR);
  await w.link(KICK_A, 'widz');
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), false);
  assert.equal(w.discord.calls.adds.length, 0);
});

it('odłączenie konta podczas grant: rola nie zostaje i nie wraca po restarcie', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  let odlaczono = false;
  w.discord.hooks.afterAdd = async () => {
    if (!odlaczono) { odlaczono = true; assert.equal(await w.unlink(KICK_A), true); }
  };
  await w.run();
  w.discord.hooks.afterAdd = null;
  // „restart” workera: kolejne przebiegi od zera, lease po starych zadaniach wygasa.
  for (let i = 0; i < 3; i++) { w.expireLeases(); await w.run(); }
  assert.equal(w.discord.held.has(ROLE_A), false, 'stare zadanie nie może przywrócić roli po unlinku');
  const row = w.rowFor(KICK_A);
  assert.equal(row.desired_state, 'revoke');
  assert.equal(row.status, 'revoked');
});

it('ponowne połączenie innego konta Kick podczas revoke: rola zostaje dla nowego konta', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'stare', Date.now() + HOUR);
  await w.sub(KICK_B, 'nowe', Date.now() + HOUR);
  await w.link(KICK_A, 'stare');
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), true);

  w.expireSub(KICK_A);
  await w.reconcile();
  let polaczono = false;
  w.discord.hooks.afterRemove = async () => {
    if (!polaczono) { polaczono = true; await w.link(KICK_B, 'nowe'); }
  };
  await w.run();
  w.discord.hooks.afterRemove = null;
  for (let i = 0; i < 3; i++) { w.expireLeases(); await w.run(); }
  assert.equal(w.discord.held.has(ROLE_A), true, 'nowe powiązanie z aktywną subskrypcją ma mieć rolę');
  assert.equal(w.rowFor(KICK_B).status, 'granted');
  assert.equal(w.rowFor(KICK_A).desired_state, 'revoke');
  assert.notEqual(w.rowFor(KICK_A).status, 'granted');
});

it('zmiana roli podczas grant: stara rola jest odebrana, nowa nadana', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  let zmieniono = false;
  w.discord.hooks.afterAdd = async (roleId) => {
    if (!zmieniono && roleId === ROLE_A) {
      zmieniono = true;
      await w.repo.ustawRole({ broadcasterId: BROADCASTER, guildId: GUILD, roleId: ROLE_B, actorId: ADMIN });
    }
  };
  await w.run();
  w.discord.hooks.afterAdd = null;
  for (let i = 0; i < 4; i++) { w.expireLeases(); await w.run(); }
  assert.equal(w.discord.held.has(ROLE_A), false, 'stara rola nie może zostać');
  assert.equal(w.discord.held.has(ROLE_B), true);
  assert.equal(w.rowFor(KICK_A, ROLE_A).desired_state, 'revoke');
  assert.equal(w.rowFor(KICK_A, ROLE_B).status, 'granted');
});

it('zmiana roli, gdy stare zadanie revoke czeka w kolejce, nie traci odebrania starej roli', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  await w.run();
  w.expireSub(KICK_A);
  await w.reconcile(); // revoke ROLE_A czeka w kolejce
  await w.repo.ustawRole({ broadcasterId: BROADCASTER, guildId: GUILD, roleId: ROLE_B, actorId: ADMIN });
  for (let i = 0; i < 3; i++) { w.expireLeases(); await w.run(); }
  assert.equal(w.discord.held.has(ROLE_A), false);
  assert.equal(w.discord.held.has(ROLE_B), false, 'subskrypcja wygasła: nowa rola nie może zostać nadana');
});

it('stara generacja nie może zatwierdzić wyniku po zmianie desired state', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  const row = w.rowFor(KICK_A);
  const leaseToken = 'stary-worker-lease-token-0001';
  assert.equal(await w.repo.przejmijZadanieRoli({ broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken, leaseMs: 60_000 }), true);
  await w.unlink(KICK_A); // desired -> revoke, generacja +1
  const saved = await w.repo.zakonczZadanieRoli({
    broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken, status: 'granted',
  });
  assert.equal(saved, false);
  const po = w.rowFor(KICK_A);
  assert.equal(po.desired_state, 'revoke');
  assert.notEqual(po.status, 'granted');
  assert.ok(po.operation_generation > row.operation_generation);
});

it('unlink + relink wraca do tego samego desired_state: wynik starej generacji jest odrzucony', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  const row = w.rowFor(KICK_A);
  const leaseToken = 'stary-worker-lease-token-0004';
  assert.equal(await w.repo.przejmijZadanieRoli({ broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken, leaseMs: 60_000 }), true);
  await w.unlink(KICK_A);
  await w.link(KICK_A, 'widz');
  const po = w.rowFor(KICK_A);
  assert.equal(po.desired_state, 'grant', 'desired_state wrócił do grant');
  assert.ok(po.operation_generation > row.operation_generation);
  // Samo desired_state nie odróżnia nowej generacji od starej: musi rozstrzygnąć generacja.
  assert.equal(await w.repo.zakonczZadanieRoli({
    broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken, status: 'granted',
  }), false);
  assert.notEqual(w.rowFor(KICK_A).status, 'granted');
});

it('worker z wygasłym lease (bez przejęcia przez innego) nie może zatwierdzić wyniku', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  const row = w.rowFor(KICK_A);
  const leaseToken = 'stary-worker-lease-token-0005';
  assert.equal(await w.repo.przejmijZadanieRoli({ broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken, leaseMs: 60_000 }), true);
  w.expireLeases();
  assert.equal(await w.repo.zakonczZadanieRoli({
    broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken, status: 'granted',
  }), false);
  assert.notEqual(w.rowFor(KICK_A).status, 'granted');
});

it('dwa workery: to samo zadanie przejmuje dokładnie jeden', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  const row = w.rowFor(KICK_A);
  const wyniki = await Promise.all(['worker-a-lease-token-000001', 'worker-b-lease-token-000002'].map((leaseToken) =>
    w.repo.przejmijZadanieRoli({ broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken, leaseMs: 60_000 })));
  assert.equal(wyniki.filter(Boolean).length, 1);
});

it('worker traci lease w trakcie REST: spóźniony wynik jest odrzucony, a kolejny worker kończy zadanie', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  const row = w.rowFor(KICK_A);
  const stary = 'stary-worker-lease-token-0002';
  assert.equal(await w.repo.przejmijZadanieRoli({ broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken: stary, leaseMs: 60_000 }), true);
  w.expireLeases(); // stary worker „zawisł” dłużej niż lease
  await w.run(); // nowy worker przejmuje i kończy
  assert.equal(w.rowFor(KICK_A).status, 'granted');
  assert.equal(await w.repo.odnowLeaseZadaniaRoli({ broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken: stary }), false);
  assert.equal(await w.repo.zakonczZadanieRoli({
    broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken: stary, status: 'revoked',
  }), false, 'spóźniony stary worker nie może nadpisać wyniku');
  assert.equal(w.rowFor(KICK_A).status, 'granted');
});

it('restart workera po przerwanym zadaniu: porzucone lease wygasa i zadanie się kończy', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  const row = w.rowFor(KICK_A);
  await w.repo.przejmijZadanieRoli({ broadcasterId: BROADCASTER, id: row.id, generation: row.operation_generation, leaseToken: 'porzucone-lease-token-000003', leaseMs: 60_000 });
  await w.run(); // lease jeszcze ważne: nic nie wolno zrobić
  assert.equal(w.discord.held.has(ROLE_A), false);
  w.expireLeases();
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), true);
  assert.equal(w.rowFor(KICK_A).status, 'granted');
});

it('błąd Discord REST 5xx: brak fałszywego sukcesu, ponowienie po upływie opóźnienia', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  w.discord.hooks.addError = Object.assign(new Error('Discord 503'), { status: 503 });
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), false);
  assert.notEqual(w.rowFor(KICK_A).status, 'granted');
  w.discord.hooks.addError = null;
  w.expireLeases();
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), true);
  assert.equal(w.rowFor(KICK_A).status, 'granted');
});

it('błąd weryfikacji subskrypcji: grant nie następuje (fail-closed), po powrocie usługi następuje', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  w.kickDown = true;
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), false, 'bez weryfikacji subskrypcji nie wolno nadać roli');
  assert.equal(w.discord.calls.adds.length, 0);
  assert.notEqual(w.rowFor(KICK_A).status, 'granted');
  w.kickDown = false;
  w.expireLeases();
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), true);
  assert.equal(w.rowFor(KICK_A).status, 'granted');
});

it('awaria weryfikacji nie blokuje odebrania roli po wygaśnięciu subskrypcji', async () => {
  const w = await utworzSwiat();
  await w.sub(KICK_A, 'widz', Date.now() + HOUR);
  await w.link(KICK_A, 'widz');
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), true);
  w.kickDown = true;
  w.expireSub(KICK_A);
  await w.reconcile();
  w.expireLeases();
  await w.run();
  assert.equal(w.discord.held.has(ROLE_A), false);
  assert.equal(w.rowFor(KICK_A).status, 'revoked');
});

it('duplikat i opóźniony webhook nie cofają ani nie skracają subskrypcji', async () => {
  const w = await utworzSwiat();
  const nowy = Date.now() + 2 * HOUR;
  const pierwszy = await w.repo.przejmijWebhook({ broadcasterId: BROADCASTER, eventId: 'evt-1', eventType: 'channel.subscription.renewal' });
  assert.equal(pierwszy.status, 'acquired');
  const duplikat = await w.repo.przejmijWebhook({ broadcasterId: BROADCASTER, eventId: 'evt-1', eventType: 'channel.subscription.renewal' });
  assert.equal(duplikat.status, 'processing');
  await w.repo.zakonczWebhook({
    broadcasterId: BROADCASTER, eventId: 'evt-1', leaseToken: pierwszy.leaseToken,
    subscriptions: [{ kickUserId: KICK_A, kickUsername: 'widz', expiresAtMs: nowy, source: 'channel.subscription.renewal' }],
  });
  assert.equal((await w.repo.przejmijWebhook({ broadcasterId: BROADCASTER, eventId: 'evt-1', eventType: 'channel.subscription.renewal' })).status, 'processed');

  const opozniony = await w.repo.przejmijWebhook({ broadcasterId: BROADCASTER, eventId: 'evt-0', eventType: 'channel.subscription.new' });
  await w.repo.zakonczWebhook({
    broadcasterId: BROADCASTER, eventId: 'evt-0', leaseToken: opozniony.leaseToken,
    subscriptions: [{ kickUserId: KICK_A, kickUsername: 'widz', expiresAtMs: Date.now() + HOUR, source: 'channel.subscription.new' }],
  });
  const stan = await w.repo.sprawdzSubskrypcje({ broadcasterId: BROADCASTER, kickUserId: KICK_A, kickUsername: 'widz' });
  assert.equal(stan.status, 'active');
  assert.equal(stan.expires_at_ms, nowy, 'starszy webhook nie może skrócić ważności');
});
