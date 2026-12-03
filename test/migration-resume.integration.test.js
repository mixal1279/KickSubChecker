import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';

const sekret = 'test-secret';
const sekretAdmina = 'test-admin-secret';
const kanal = '123456789';
const token = 'test-access-token';
const teraz = Date.now();

function utworzSrodowisko({ bladCheckpoint = false, bladFinalizacji = false, bladMarkera = false, bladImportBatch = false, bladListy = false, niekompletnaStrona = false, blokujPierwszyOdczyt = false, niepoprawnyPierwszyLink = false, duplikatKickIdNaDrugiejStronie = false, fazaPoczatkowa = 'links', subskrypcje = 0, countsJson = null, cursorPoczatkowy = null } = {}) {
  const rekordy = new Map();
  const subskrypcjeD1 = new Map();
  const markery = new Set();
  const konfiguracjaKv = new Map([['config:broadcaster_id', kanal]]);
  if (fazaPoczatkowa === 'subscriptions') markery.add('links|link:discord:10000000000000000');
  let stan = null;
  let bladCheckpointRaz = bladCheckpoint;
  let bladFinalizacjiRaz = bladFinalizacji;
  let bladMarkeraRaz = bladMarkera;
  let bladImportBatchRaz = bladImportBatch;
  let bladListyRaz = bladListy;
  let niekompletnaStronaRaz = niekompletnaStrona;
  let zwolnijOdczyt;
  let sygnalOdczytu;
  const odczytRozpoczety = new Promise((resolve) => { sygnalOdczytu = resolve; });
  const bramkaOdczytu = new Promise((resolve) => { zwolnijOdczyt = resolve; });
  let zablokowano = false;
  const wywolania = [];

  const db = {
    prepare(sql) {
      return {
        sql,
        bind(...args) {
          return {
            sql, args,
            async run() {
              wywolania.push({ typ: 'run', sql, args });
              if (sql.includes('INSERT INTO channels')) return { success: true, meta: { changes: 1 } };
              if (sql.includes('INSERT INTO migration_runs')) {
                const [broadcasterId, leaseToken, leaseMs, started, updated, tokenPowtorzony] = args;
                const now = Date.now();
                const expiry = now + leaseMs;
                if (!stan) {
                  stan = { broadcaster_id: broadcasterId, status: 'running', phase: fazaPoczatkowa, cursor: null, counts_json: fazaPoczatkowa === 'subscriptions' ? JSON.stringify({ links_seen: 1, links_valid: 1, links_imported: 1, links_skipped: 0, links_conflicts: 0 }) : '{}', lease_token: leaseToken, lease_expires_at_ms: expiry, started_at_ms: started, updated_at_ms: updated };
                  return { success: true, meta: { changes: 1 } };
                }
                if (stan.status !== 'completed' && (
                  stan.lease_expires_at_ms == null
                  || stan.lease_expires_at_ms <= now
                  || stan.lease_token === tokenPowtorzony
                )) {
                  stan.lease_token = leaseToken;
                  stan.lease_expires_at_ms = expiry;
                  stan.updated_at_ms = updated;
                  return { success: true, meta: { changes: 1 } };
                }
                return { success: true, meta: { changes: 0 } };
              }
              if (sql.includes('UPDATE migration_runs SET phase')) {
                if (bladCheckpointRaz) {
                  bladCheckpointRaz = false;
                  throw new Error('symulowana awaria checkpointu');
                }
                const [phase, cursor, counts, leaseMs, broadcasterId, leaseToken] = args;
                const now = Date.now();
                if (!stan || stan.broadcaster_id !== broadcasterId || stan.status !== 'running' || stan.lease_token !== leaseToken || stan.lease_expires_at_ms <= now) return { success: true, meta: { changes: 0 } };
                Object.assign(stan, { phase, cursor, counts_json: counts, lease_expires_at_ms: now + leaseMs, updated_at_ms: now });
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE migration_runs SET status = \'completed\'')) {
                if (bladFinalizacjiRaz) {
                  bladFinalizacjiRaz = false;
                  throw new Error('symulowana awaria finalizacji');
                }
                const [broadcasterId, leaseToken] = args;
                const now = Date.now();
                if (!stan || stan.broadcaster_id !== broadcasterId || stan.lease_token !== leaseToken || stan.lease_expires_at_ms <= now) return { success: true, meta: { changes: 0 } };
                Object.assign(stan, { status: 'completed', phase: 'completed', cursor: null, lease_token: null, lease_expires_at_ms: null, completed_at_ms: now, updated_at_ms: now });
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes('UPDATE migration_runs SET lease_token = NULL')) {
                const [updated, broadcasterId, leaseToken] = args;
                if (stan?.broadcaster_id === broadcasterId && stan.status === 'running' && stan.lease_token === leaseToken) {
                  Object.assign(stan, { lease_token: null, lease_expires_at_ms: null, updated_at_ms: updated });
                  return { success: true, meta: { changes: 1 } };
                }
                return { success: true, meta: { changes: 0 } };
              }
              throw new Error('Nieobsługiwane SQL run: ' + sql);
            },
            async first() {
              wywolania.push({ typ: 'first', sql, args });
              if (sql.includes('FROM migration_runs')) return stan ? { ...stan } : null;
              if (sql.includes('FROM migration_items')) {
                if (sql.includes('SUM(CASE')) {
                  const links = [...markery].filter(x => x.startsWith('links|')).length;
                  const subscriptions = [...markery].filter(x => x.startsWith('subscriptions|')).length;
                  return { links, subscriptions, total: links + subscriptions };
                }
                if (sql.includes("phase = 'links'")) return markery.has('links|' + args[1]) ? { imported: 1 } : null;
                if (sql.includes("phase = 'subscriptions'")) return markery.has('subscriptions|' + args[1]) ? { imported: 1 } : null;
              }
              throw new Error('Nieobsługiwane SQL first: ' + sql);
            },
          };
        },
      };
    },
    async batch(polecenia) {
      wywolania.push({ typ: 'batch', liczba: polecenia.length });
      if (bladImportBatchRaz && polecenia.length === 4 && polecenia[0].sql.includes('INSERT INTO account_links')) {
        bladImportBatchRaz = false;
        throw new Error('symulowana awaria D1 batch');
      }
      if (polecenia.length === 2 && polecenia[0].sql.includes('INSERT INTO channels') && polecenia[1].sql.includes('INSERT INTO migration_runs')) {
        const [kanalId, nick, created, updated, sprawdzKanal, tokenNowy] = polecenia[0].args;
        const now = Date.now();
        const aktywny = stan && stan.broadcaster_id === sprawdzKanal && stan.status === 'running' && stan.lease_expires_at_ms > now && stan.lease_token !== tokenNowy;
        if (!aktywny) wywolania.push({ typ: 'channel_upsert', kanalId, nick });
        const [broadcasterId, leaseToken, leaseMs, started, changed, tokenAgain] = polecenia[1].args;
        const expiry = now + leaseMs;
        let zmiany = 0;
        if (!aktywny && (!stan || stan.status !== 'completed') && (!stan || stan.lease_expires_at_ms == null || stan.lease_expires_at_ms <= now || stan.lease_token === tokenAgain)) {
          if (!stan) stan = { broadcaster_id: broadcasterId, status: 'running', phase: fazaPoczatkowa, cursor: cursorPoczatkowy, counts_json: countsJson ?? (fazaPoczatkowa === 'subscriptions' ? JSON.stringify({ links_seen: 1, links_valid: 1, links_imported: 1, links_skipped: 0, links_conflicts: 0 }) : '{}'), lease_token: leaseToken, lease_expires_at_ms: expiry, started_at_ms: started, updated_at_ms: changed };
          else Object.assign(stan, { lease_token: leaseToken, lease_expires_at_ms: expiry, updated_at_ms: changed });
          zmiany = 1;
        }
        return [{ success: true, meta: { changes: aktywny ? 0 : 1 } }, { success: true, meta: { changes: zmiany } }];
      }
      const leaseAktywny = (broadcasterId, leaseToken) => Boolean(
        stan && stan.broadcaster_id === broadcasterId && stan.status === 'running'
        && stan.lease_token === leaseToken && stan.lease_expires_at_ms > Date.now()
      );
      const snapshot = {
        rekordy: new Map([...rekordy].map(([key, value]) => [key, { ...value }])),
        subskrypcjeD1: new Map([...subskrypcjeD1].map(([key, value]) => [key, { ...value }])),
        markery: new Set(markery),
      };
      try {
      for (const polecenie of polecenia) {
        if (polecenie.sql.includes('INSERT INTO account_links')) {
          const [broadcasterId, discordId, kickId, username, linkedAt, updatedAt, leaseBroadcaster, leaseToken] = polecenie.args;
          if (!leaseAktywny(leaseBroadcaster, leaseToken)) continue;
          const key = broadcasterId + '|' + discordId;
          const conflict = [...rekordy.entries()].some(([otherKey, record]) => (
            otherKey !== key && record.kickId === kickId
          ));
          if (!rekordy.has(key) && !conflict) rekordy.set(key, { kickId, username, linkedAt, updatedAt });
        } else if (polecenie.sql.includes('UPDATE account_links SET kick_user_id')) {
          const [kickId, username, updatedAt, broadcasterId, discordId, checkBroadcaster, checkKickId, checkDiscordId, leaseBroadcaster, leaseToken] = polecenie.args;
          const key = checkBroadcaster + '|' + discordId;
          const conflict = [...rekordy.entries()].some(([otherKey, record]) => (
            otherKey !== key && otherKey.startsWith(checkBroadcaster + '|') && record.kickId === checkKickId
          ));
          const existing = rekordy.get(key);
          if (existing && !conflict && leaseAktywny(leaseBroadcaster, leaseToken)) {
            Object.assign(existing, { kickId, username, updatedAt });
          }
        } else if (polecenie.sql.includes('INSERT OR IGNORE INTO migration_items') && polecenie.sql.includes("'links'")) {
          const [broadcasterId, sourceKey, importedAt, checkBroadcaster, discordId, kickId, leaseBroadcaster, leaseToken] = polecenie.args;
          const link = rekordy.get(checkBroadcaster + '|' + discordId);
          if (link?.kickId === kickId && leaseAktywny(leaseBroadcaster, leaseToken)) markery.add('links|' + sourceKey);
        } else if (polecenie.sql.includes('INSERT OR IGNORE INTO migration_items') && polecenie.sql.includes("'subscriptions'")) {
          const [broadcasterId, sourceKey, importedAt, checkBroadcaster, subscriberKey, leaseBroadcaster, leaseToken] = polecenie.args;
          if (subskrypcjeD1.has(checkBroadcaster + '|' + subscriberKey) && leaseAktywny(leaseBroadcaster, leaseToken)) markery.add('subscriptions|' + sourceKey);
        } else if (polecenie.sql.toLowerCase().includes("select ?, '__lease_lost__'")) {
          const [broadcasterId, sourceKey, importedAt, leaseBroadcaster, leaseToken] = polecenie.args;
          if (!leaseAktywny(leaseBroadcaster, leaseToken)) throw new Error('CHECK constraint failed: phase');
        } else if (polecenie.sql.includes('INSERT INTO subscriptions')) {
          const [broadcasterId, subscriberKey, kickId, , , username, expiry, source, , leaseBroadcaster, leaseToken] = polecenie.args;
          if (leaseAktywny(leaseBroadcaster, leaseToken)) subskrypcjeD1.set(broadcasterId + '|' + subscriberKey, { kickId, username, expiry, source });
        } else if (polecenie.sql.includes('SELECT CASE WHEN EXISTS')) {
          continue;
        } else {
          throw new Error('Nieobsługiwane SQL batch: ' + polecenie.sql);
        }
      }
      } catch (error) {
        rekordy.clear(); for (const [key, value] of snapshot.rekordy) rekordy.set(key, value);
        subskrypcjeD1.clear(); for (const [key, value] of snapshot.subskrypcjeD1) subskrypcjeD1.set(key, value);
        markery.clear(); for (const marker of snapshot.markery) markery.add(marker);
        throw error;
      }
      return polecenia.map((polecenie) => {
        const wynik = { success: true, meta: { changes: 1 }, results: [] };
        if (polecenie.sql.includes('SELECT CASE WHEN EXISTS')) {
          const args = polecenie.args;
          const lease = leaseAktywny(args[0], args[1]);
          const phase = polecenie.sql.includes("phase = 'links'") ? 'links' : 'subscriptions';
          const sourceKey = phase === 'links' ? args[5] : args[4];
          const subscriptionMatches = phase !== 'subscriptions'
            || subskrypcjeD1.has(args[0] + '|' + args[2]);
          const linkMatches = phase !== 'links'
            || rekordy.get(args[4] + '|' + args[2])?.kickId === args[3];
          wynik.results = [{
            imported: lease && markery.has(phase + '|' + sourceKey) && linkMatches && subscriptionMatches ? 1 : (lease ? 0 : -1),
          }];
        }
        return wynik;
      });
    },
  };

  const wpisy = new Map();
  for (let i = 0; i < subskrypcje; i++) {
    const username = 'Sub' + i;
    wpisy.set('sub:' + username.toLowerCase(), { username, user_id: String(300000000 + i), expires_at: new Date(Date.now() + 86400000).toISOString(), source: 'admin' });
  }
  for (let i = 0; i < (fazaPoczatkowa === 'subscriptions' ? 0 : 50); i++) {
    const discordId = String(10000000000000000n + BigInt(i));
    const kickId = niepoprawnyPierwszyLink && i === 0
      ? 'invalid-kick-id'
      : (duplikatKickIdNaDrugiejStronie && i === 20 ? '200000000' : String(200000000 + i));
    const key = 'link:discord:' + discordId;
    wpisy.set(key, { discord_id: discordId, kick_user_id: kickId, username: 'Widz' + i });
  }

  let tokenyWlasciciela = null;
  let blokadaOdswiezania = false;
  let stanCutoveru = null;
  let stanGlobalnyCutoveru = null;
  const preflightId = '22222222-2222-4222-8222-222222222222';
  const magazynPreflightu = {
    // Import korzysta z istniejącej, ukończonej sesji preflightu.
    // Metody tworzenia i aktualizacji sesji są wymagane przez kontrakt DO,
    // ale w tych testach nie wykonujemy ponownie dry-run.
    async utworzPreflightMigracji() {
      throw new Error('Test importu nie powinien tworzyć nowego preflightu.');
    },
    async zapiszStronePreflightMigracji() {
      throw new Error('Test importu nie powinien modyfikować preflightu.');
    },
    async pobierzPreflightMigracji({ broadcasterId, sessionId }) {
      if (broadcasterId !== kanal || sessionId !== preflightId) return null;
      const linki = [...wpisy.keys()].filter(key => key.startsWith('link:discord:')).length;
      const subskrypcje = [...wpisy.keys()].filter(key => key.startsWith('sub:')).length;
      return {
        session_id: preflightId, broadcaster_id: kanal,
        expires_at_ms: Date.now() + 86_400_000,
        complete: true, links_complete: true, subscriptions_complete: true,
        counts: {
          links_seen: linki, links_valid: linki, links_skipped: 0, links_duplicates: 0,
          subscriptions_seen: subskrypcje, subscriptions_valid: subskrypcje,
          subscriptions_skipped: 0, errors: [], errors_truncated: false,
        },
      };
    },
  };
  const env = {
    OAUTH_TOKENS: {
      getByName(nazwa) {
        if (nazwa.startsWith('migration-preflight-')) return magazynPreflightu;
        if (nazwa === 'cutover-registry') {
          return {
            async pobierzGlobalnyStanCutoveru() {
              return stanGlobalnyCutoveru ? { ...stanGlobalnyCutoveru } : null;
            },
            async oznaczGlobalnyCutoverD1(id) {
              if (stanGlobalnyCutoveru && stanGlobalnyCutoveru.broadcaster_id !== id) {
                throw new Error('installation broadcaster mismatch');
              }
              stanGlobalnyCutoveru = { broadcaster_id: id, backend: 'd1' };
              return true;
            },
          };
        }
        if (nazwa.startsWith('cutover-')) {
          const broadcasterId = nazwa.slice('cutover-'.length);
          return {
            async pobierzStanCutoveru(id) {
              if (stanCutoveru && stanCutoveru.broadcaster_id !== id) throw new Error('broadcaster mismatch');
              return stanCutoveru?.backend || null;
            },
            async oznaczCutoverD1(id) {
              if (id !== broadcasterId || (stanCutoveru && stanCutoveru.broadcaster_id !== id)) {
                throw new Error('broadcaster mismatch');
              }
              stanCutoveru = { broadcaster_id: id, backend: 'd1' };
              return true;
            },
          };
        }
        assert.equal(nazwa, 'refresh-owner');
        return {
          async pobierzTokeny() { return tokenyWlasciciela; },
          async nowaGeneracjaOAuth() { return 1; },
          async zainicjujTokeny(dane) {
            if (!tokenyWlasciciela) tokenyWlasciciela = { ...dane };
            return { ...tokenyWlasciciela };
          },
          async zapiszTokeny(dane) { tokenyWlasciciela = { ...dane }; return true; },
          async zapiszOdswiezoneTokeny(dane) {
            tokenyWlasciciela = { ...dane };
            return true;
          },
          async zarezerwujBlokade() {
            if (blokadaOdswiezania) return null;
            blokadaOdswiezania = true;
            return 'test-lease';
          },
          async zwolnijBlokade(_nazwa, id) {
            if (id !== 'test-lease' || !blokadaOdswiezania) return false;
            blokadaOdswiezania = false;
            return true;
          },
        };
      },
    },
    BOT_API_SECRET: sekret,
    ADMIN_API_SECRET: sekretAdmina,
    KICK_BROADCASTER_ID: kanal,
    D1_ENABLED: 'false',
    MIGRATION_WRITE_FREEZE: 'true',
    DB: db,
    SUBS_KV: {
      async get(key, type) {
        if (konfiguracjaKv.has(key)) return konfiguracjaKv.get(key);
        if (key === 'ljay:tokens') return { access_token: token, refresh_token: 'refresh', expires_at: Date.now() + 300000 };
        if (key.startsWith('link:discord:')) {
          if (blokujPierwszyOdczyt && !zablokowano) {
            zablokowano = true;
            sygnalOdczytu();
            await bramkaOdczytu;
          }
          const value = wpisy.get(key) ?? null;
          return type === 'json' ? value : value;
        }
        if (key.startsWith('sub:')) {
          const value = wpisy.get(key) ?? null;
          return type === 'json' ? value : value;
        }
        return null;
      },
      async list({ prefix, cursor, limit = 1000 }) {
        if (bladListyRaz) {
          bladListyRaz = false;
          throw new Error('symulowana awaria KV list');
        }
        if (niekompletnaStronaRaz) {
          niekompletnaStronaRaz = false;
          return { keys: [], list_complete: false };
        }
        const keys = [...wpisy.keys()].filter(key => key.startsWith(prefix)).sort();
        const offset = cursor == null ? 0 : Number(cursor);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
          throw new Error('Nieprawidłowy cursor lub limit KV.');
        }
        const wybrane = keys.slice(offset, offset + limit);
        const nastepnyOffset = offset + wybrane.length;
        const listComplete = nastepnyOffset >= keys.length;
        return {
          keys: wybrane.map(name => ({ name })),
          list_complete: listComplete,
          ...(listComplete ? {} : { cursor: String(nastepnyOffset) }),
        };
      },
      async put(key, value) {
        if (key === 'config:d1_cutover_complete' && bladMarkeraRaz) {
          bladMarkeraRaz = false;
          throw new Error('symulowana awaria zapisu markera cutoveru');
        }
        if (!['config:broadcaster_id', 'config:d1_cutover_complete'].includes(key)) {
          throw new Error('Migracja nie powinna zapisywać danych biznesowych do KV.');
        }
        if (key === 'config:d1_cutover_complete' && value !== kanal) {
          throw new Error('Marker cutoveru musi wskazywać właściwy kanał.');
        }
        konfiguracjaKv.set(key, value);
      },
      async delete() { throw new Error('Migracja nie powinna usuwać KV.'); },
    },
  };

  return {
    env, stan: () => stan, rekordy, subskrypcjeD1, markery, konfiguracjaKv, wywolania,
    pobierzLatch: () => stanCutoveru,
    naprawPierwszyLink() {
      const discordId = '10000000000000000';
      wpisy.set('link:discord:' + discordId, {
        discord_id: discordId, kick_user_id: '200000000', username: 'Widz0',
      });
    },
    zmienDrugiLink() {
      const discordId = '10000000000000001';
      wpisy.set('link:discord:' + discordId, {
        discord_id: discordId, kick_user_id: '299999999', username: 'Widz1',
      });
    },
    odczytRozpoczety, odblokujOdczyt: zwolnijOdczyt,
  };
}

function requestMigracji() {
  return new Request('https://worker.test/api/admin/migrate-kv?dry_run=false&preflight_id=22222222-2222-4222-8222-222222222222', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + sekretAdmina },
  });
}

async function zFetchiemKick(fn) {
  const poprzedniFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), 'https://api.kick.com/public/v1/users');
    return new Response(JSON.stringify({ data: [{ user_id: kanal, username: 'testchannel' }] }), { status: 200 });
  };
  try { return await fn(); } finally { globalThis.fetch = poprzedniFetch; }
}

test('handler wznawia import 50 linków po awarii checkpointu i paginuje po 16', async () => {
  const srodowisko = utworzSrodowisko({ bladCheckpoint: true });
  await zFetchiemKick(async () => {
    const pierwsza = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(pierwsza.status, 500);
    assert.equal(srodowisko.rekordy.size, 16);
    assert.equal(srodowisko.markery.size, 16);
    assert.equal(srodowisko.stan().phase, 'links');
    assert.equal(srodowisko.stan().cursor, null);
    assert.equal(JSON.parse(srodowisko.stan().counts_json).links_seen ?? 0, 0);

    const wznowiona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(wznowiona.status, 200);
    const raport = await wznowiona.json();
    assert.equal(raport.processed_this_request, 16);
    assert.equal(raport.links_imported, 16);
    assert.equal(raport.has_more, true);
    assert.equal(srodowisko.stan().cursor, '16');

    const drugaStrona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(drugaStrona.status, 200);
    const raportDrugi = await drugaStrona.json();
    assert.equal(raportDrugi.processed_this_request, 16);
    assert.equal(raportDrugi.links_imported, 32);
    assert.equal(srodowisko.stan().cursor, '32');

    const trzeciaStrona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(trzeciaStrona.status, 200);
    const raportTrzeci = await trzeciaStrona.json();
    assert.equal(raportTrzeci.processed_this_request, 16);
    assert.equal(raportTrzeci.links_imported, 48);
    assert.equal(srodowisko.stan().cursor, '48');

    const czwartaStrona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(czwartaStrona.status, 200);
    const raportCzwarty = await czwartaStrona.json();
    assert.equal(raportCzwarty.processed_this_request, 2);
    assert.equal(raportCzwarty.links_imported, 50);
    assert.equal(srodowisko.rekordy.size, 50);
    assert.equal(srodowisko.markery.size, 50);
    assert.equal(srodowisko.stan().phase, 'subscriptions');
    assert.equal(srodowisko.stan().cursor, null);
    assert.equal(JSON.parse(srodowisko.stan().counts_json).links_seen, 50);
  });
});

test('błędy z wcześniejszych stron blokują cutover i pozwalają wznowić po naprawie KV', async () => {
  const srodowisko = utworzSrodowisko({ niepoprawnyPierwszyLink: true });
  await zFetchiemKick(async () => {
    const pierwsza = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(pierwsza.status, 200);
    const raportPierwszy = await pierwsza.json();
    assert.equal(raportPierwszy.links_skipped, 1);
    assert.deepEqual(raportPierwszy.errors, [{
      type: 'link', key: 'link:discord:10000000000000000', reason: 'invalid_record',
    }]);

    const druga = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(druga.status, 200);
    const raportDrugi = await druga.json();
    assert.equal(raportDrugi.links_seen, 32);
    assert.equal(raportDrugi.links_skipped, 1);
    assert.equal(raportDrugi.errors.length, 1, 'błąd z pierwszej strony musi przetrwać checkpoint');

    const trzeciaStrona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(trzeciaStrona.status, 200);
    const czwartaStrona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(czwartaStrona.status, 200);
    const finalna = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(finalna.status, 409);
    const raportZablokowany = await finalna.json();
    assert.equal(raportZablokowany.complete, false);
    assert.equal(raportZablokowany.blocked, true);
    assert.equal(raportZablokowany.needs_rescan, true);
    assert.equal(raportZablokowany.links_skipped, 1);
    assert.equal(raportZablokowany.errors.length, 1);
    assert.equal(srodowisko.stan().status, 'running');
    assert.equal(srodowisko.stan().phase, 'links');
    assert.equal(srodowisko.stan().cursor, null);
    assert.equal(JSON.parse(srodowisko.stan().counts_json).scan_blocked, true);
    assert.equal(srodowisko.pobierzLatch(), null);
    assert.equal(srodowisko.konfiguracjaKv.has('config:d1_cutover_complete'), false);

    srodowisko.naprawPierwszyLink();
    srodowisko.zmienDrugiLink();
    let odpowiedz;
    for (let i = 0; i < 5; i++) {
      odpowiedz = await worker.fetch(requestMigracji(), srodowisko.env);
    }
    assert.equal(odpowiedz.status, 200);
    const raportNaprawiony = await odpowiedz.json();
    assert.equal(raportNaprawiony.complete, true);
    assert.equal(raportNaprawiony.links_skipped, 0);
    assert.equal(raportNaprawiony.links_conflicts, 0);
    assert.equal(raportNaprawiony.errors.length, 0);
    assert.equal(srodowisko.stan().status, 'completed');
    assert.equal(srodowisko.rekordy.get(kanal + '|10000000000000001').kickId, '299999999',
      'rescan musi uzgodnić poprawiony rekord nawet jeśli stary source_key ma już marker');
    assert.equal(srodowisko.konfiguracjaKv.get('config:d1_cutover_complete'), kanal);
    assert.deepEqual(srodowisko.pobierzLatch(), { broadcaster_id: kanal, backend: 'd1' });
  });
});

test('konflikt UNIQUE z późniejszej strony blokuje cutover mimo poprawnych markerów pozostałych linków', async () => {
  const srodowisko = utworzSrodowisko({ duplikatKickIdNaDrugiejStronie: true });
  await zFetchiemKick(async () => {
    let odpowiedz;
    for (let i = 0; i < 5; i++) {
      odpowiedz = await worker.fetch(requestMigracji(), srodowisko.env);
    }
    assert.equal(odpowiedz.status, 409);
    const raport = await odpowiedz.json();
    assert.equal(raport.complete, false);
    assert.equal(raport.blocked, true);
    assert.equal(raport.links_seen, 50);
    assert.equal(raport.links_valid, 50);
    assert.equal(raport.links_skipped, 1);
    assert.equal(raport.links_conflicts, 1);
    assert.deepEqual(raport.errors, [{
      type: 'link', key: 'link:discord:10000000000000020', reason: 'unique_conflict',
    }]);
    assert.equal(srodowisko.rekordy.size, 49);
    assert.equal(srodowisko.markery.size, 49);
    assert.equal(srodowisko.pobierzLatch(), null);
    assert.equal(srodowisko.konfiguracjaKv.has('config:d1_cutover_complete'), false);
  });
});

test('wznowienie z checkpointu completed nie zatwierdza starego raportu z pominięciami', async () => {
  const srodowisko = utworzSrodowisko({
    fazaPoczatkowa: 'completed',
    countsJson: JSON.stringify({
      links_seen: 1, links_valid: 1, links_imported: 0,
      links_skipped: 1, links_conflicts: 0,
      subscriptions_seen: 0, subscriptions_valid: 0, subscriptions_imported: 0,
      subscriptions_skipped: 0,
      errors: [{ type: 'link', key: 'link:discord:10000000000000000', reason: 'invalid_record' }],
      errors_truncated: false,
    }),
  });
  await zFetchiemKick(async () => {
    const response = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(response.status, 409);
    const raport = await response.json();
    assert.equal(raport.blocked, true);
    assert.equal(raport.needs_rescan, true);
    assert.equal(raport.links_skipped, 1);
    assert.equal(raport.errors.length, 1);
    assert.equal(srodowisko.stan().phase, 'links');
    assert.equal(srodowisko.stan().cursor, null);
    assert.equal(JSON.parse(srodowisko.stan().counts_json).scan_blocked, true);
    assert.equal(srodowisko.pobierzLatch(), null);
    assert.equal(srodowisko.konfiguracjaKv.has('config:d1_cutover_complete'), false);
  });
});

test('drugi request handlera dostaje 409, gdy pierwszy utrzymuje lease', async () => {
  const srodowisko = utworzSrodowisko({ blokujPierwszyOdczyt: true });
  await zFetchiemKick(async () => {
    const pierwszyPromise = worker.fetch(requestMigracji(), srodowisko.env);
    await srodowisko.odczytRozpoczety;
    const drugi = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(drugi.status, 409);
    assert.equal((await drugi.json()).error, 'migration_locked');
    srodowisko.odblokujOdczyt();
    const pierwszy = await pierwszyPromise;
    assert.equal(pierwszy.status, 200);
    assert.equal(srodowisko.rekordy.size, 16);
  });
});


test('handler wznowi import subskrypcji po awarii checkpointu bez duplikatów', async () => {
  const srodowisko = utworzSrodowisko({ bladCheckpoint: true, fazaPoczatkowa: 'subscriptions', subskrypcje: 3 });
  await zFetchiemKick(async () => {
    const pierwsza = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(pierwsza.status, 500);
    assert.equal(srodowisko.subskrypcjeD1.size, 3);
    assert.equal([...srodowisko.markery].filter((x) => x.startsWith('subscriptions|')).length, 3);
    assert.equal(srodowisko.stan().phase, 'subscriptions');
    assert.equal(srodowisko.stan().cursor, null);

    const wznowiona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(wznowiona.status, 200);
    const raport = await wznowiona.json();
    assert.equal(raport.complete, true);
    assert.equal(raport.subscriptions_imported, 3);
    assert.equal(srodowisko.subskrypcjeD1.size, 3);
    assert.equal([...srodowisko.markery].filter((x) => x.startsWith('subscriptions|')).length, 3);
  });
});

test('zablokowane żądanie nie wykonuje upsertu kanału', async () => {
  const srodowisko = utworzSrodowisko({ blokujPierwszyOdczyt: true });
  await zFetchiemKick(async () => {
    const pierwszyPromise = worker.fetch(requestMigracji(), srodowisko.env);
    await srodowisko.odczytRozpoczety;
    const liczbaUpsertowPrzed = srodowisko.wywolania.filter((x) => x.typ === 'channel_upsert').length;
    const drugi = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(drugi.status, 409);
    assert.equal(srodowisko.wywolania.filter((x) => x.typ === 'channel_upsert').length, liczbaUpsertowPrzed);
    srodowisko.odblokujOdczyt();
    await pierwszyPromise;
  });
});


test('wznowienie po awarii finalizacji nie przetwarza ponownie stron KV', async () => {
  const srodowisko = utworzSrodowisko({
    bladFinalizacji: true, fazaPoczatkowa: 'subscriptions', subskrypcje: 3,
  });
  await zFetchiemKick(async () => {
    const pierwsza = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(pierwsza.status, 500);
    assert.equal(srodowisko.stan().status, 'running');
    assert.equal(srodowisko.stan().phase, 'completed');
    assert.equal(srodowisko.subskrypcjeD1.size, 3);
    const licznikiPoPierwszej = JSON.parse(srodowisko.stan().counts_json);

    const wznowiona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(wznowiona.status, 200);
    const raport = await wznowiona.json();
    assert.equal(raport.complete, true);
    assert.equal(raport.processed_this_request, 0);
    assert.equal(raport.subscriptions_seen, 3);
    assert.equal(raport.subscriptions_valid, 3);
    assert.equal(raport.subscriptions_imported, 3);
    assert.deepEqual(JSON.parse(srodowisko.stan().counts_json), licznikiPoPierwszej);
    assert.equal(srodowisko.subskrypcjeD1.size, 3);
    assert.equal(srodowisko.stan().status, 'completed');
    assert.equal(srodowisko.konfiguracjaKv.get('config:d1_cutover_complete'), kanal);
  });
});


test('odrzuca counts_json będące tablicą i zwalnia lease', async () => {
  const srodowisko = utworzSrodowisko({ countsJson: '[]' });
  await zFetchiemKick(async () => {
    const response = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(response.status, 500);
    assert.equal(srodowisko.stan().lease_token, null);
    assert.equal(srodowisko.rekordy.size, 0);
  });
});

test('odrzuca niekompletny cursor przed odczytem strony KV', async () => {
  const srodowisko = utworzSrodowisko({ cursorPoczatkowy: 123 });
  let listy = 0;
  const oryginalnaLista = srodowisko.env.SUBS_KV.list;
  srodowisko.env.SUBS_KV.list = async (...args) => {
    listy++;
    return oryginalnaLista(...args);
  };
  await zFetchiemKick(async () => {
    const response = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(response.status, 500);
    assert.equal(listy, 0);
    assert.equal(srodowisko.stan().lease_token, null);
  });
});


test('awaria KV list zwalnia lease i pozwala bezpiecznie ponowić stronę', async () => {
  const srodowisko = utworzSrodowisko({ bladListy: true });
  await zFetchiemKick(async () => {
    const pierwsza = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(pierwsza.status, 500);
    assert.equal(srodowisko.stan().lease_token, null);
    assert.equal(srodowisko.rekordy.size, 0);

    const retry = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(retry.status, 200);
    assert.equal(srodowisko.rekordy.size, 16);
    assert.equal(srodowisko.stan().cursor, '16');
  });
});

test('awaria D1 batch nie zapisuje markerów ani rekordów i pozwala ponowić stronę', async () => {
  const srodowisko = utworzSrodowisko({ bladImportBatch: true });
  await zFetchiemKick(async () => {
    const pierwsza = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(pierwsza.status, 500);
    assert.equal(srodowisko.stan().lease_token, null);
    assert.equal(srodowisko.rekordy.size, 0);
    assert.equal(srodowisko.markery.size, 0);

    const retry = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(retry.status, 200);
    assert.equal(srodowisko.rekordy.size, 16);
    assert.equal(srodowisko.markery.size, 16);
  });
});

test('odrzuca stronę KV bez kursora przy list_complete=false', async () => {
  const srodowisko = utworzSrodowisko({ niekompletnaStrona: true });
  await zFetchiemKick(async () => {
    const response = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(response.status, 500);
    assert.equal(srodowisko.stan().lease_token, null);
    assert.equal(srodowisko.rekordy.size, 0);
    assert.equal(srodowisko.markery.size, 0);
  });
});


test('awaria zapisu markera po ukończeniu D1 pozwala wznowić cutover bez ponownego importu', async () => {
  const srodowisko = utworzSrodowisko({
    fazaPoczatkowa: 'subscriptions', subskrypcje: 3, bladMarkera: true,
  });
  let odczytyStronKv = 0;
  const lista = srodowisko.env.SUBS_KV.list;
  srodowisko.env.SUBS_KV.list = async (...args) => {
    odczytyStronKv++;
    return lista(...args);
  };

  await zFetchiemKick(async () => {
    const pierwsza = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(pierwsza.status, 500);
    assert.equal(srodowisko.stan().status, 'completed');
    assert.equal(srodowisko.subskrypcjeD1.size, 3);
    assert.equal([...srodowisko.markery].filter((x) => x.startsWith('subscriptions|')).length, 3);
    assert.equal(srodowisko.konfiguracjaKv.has('config:d1_cutover_complete'), false);
    const liczbaOdczytowPoAwarii = odczytyStronKv;

    const wznowiona = await worker.fetch(requestMigracji(), srodowisko.env);
    assert.equal(wznowiona.status, 200);
    assert.equal((await wznowiona.json()).already_completed, true);
    assert.equal(odczytyStronKv, liczbaOdczytowPoAwarii);
    assert.equal(srodowisko.subskrypcjeD1.size, 3);
    assert.equal(srodowisko.konfiguracjaKv.get('config:d1_cutover_complete'), kanal);
  });
});
