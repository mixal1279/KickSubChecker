'use strict';

const { hasUnsafeSubscriberRolePermissions } = require('./discord-role-policy.cjs');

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
} = require('./role-sync.cjs');

async function withDependency(dependency, action) {
  try {
    return await action();
  } catch (error) {
    if (error && typeof error === 'object') {
      try { error.dependency = dependency; } catch {}
    }
    throw error;
  }
}

function backoffMs(attemptCount, retryAfterMs = 0) {
  const exponent = Math.min(10, Math.max(0, Number(attemptCount) || 0));
  const base = Math.min(6 * 60 * 60_000, 15_000 * (2 ** exponent));
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.max(retryAfterMs, Math.round(base * jitter));
}

function retryAfterFromDiscord(error) {
  const direct = Number(error?.retryAfter);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const seconds = Number(error?.rawError?.retry_after ?? error?.data?.retry_after);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 0;
}

function isAmbiguousDiscordMutationError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.httpStatus);
  if (status === 401 || status === 403 || status === 429 || isPermanentRoleError(error)) return false;
  if (status >= 500) return true;
  const code = String(error?.code || error?.cause?.code || '');
  const message = String(error?.message || '');
  return /ETIMEDOUT|ECONNRESET|ECONNABORTED|UND_ERR_CONNECT_TIMEOUT/i.test(code)
    || /timeout|timed out|network|socket hang up|fetch failed/i.test(message);
}

function isPermanentRoleError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.httpStatus);
  const code = Number(error?.code ?? error?.rawError?.code);
  return status === 401 || status === 403 || code === 50001 || code === 50013
    || isUnknownGuildError(error) || isUnknownRoleError(error);
}

async function runDurableRoleQueue({ client, workerRequest, checkSub, manageRolesPermission, unsafeRolePermissions, logFn, scheduleWake }) {
  const jsonPost = (body) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    await workerRequest('/api/role-grants/reconcile', { method: 'POST' });
  } catch (error) {
    // Older KV installations have no durable D1 role queue; retain legacy sync there.
    if (Number(error?.status) === 404) return null;
    throw error;
  }

  const stats = { checked: 0, added: 0, removed: 0, errors: 0 };
  let afterId = 0;
  let pages = 0;
  let restartQueue = false;
  let queueRestarts = 0;
  while (true) {
    const response = await workerRequest(`/api/role-grants?limit=50&after_id=${afterId}`);
    if (!response || !Array.isArray(response.tasks)) throw new Error('Worker zwrócił nieprawidłową kolejkę trwałych ról.');
    for (const task of response.tasks) {
      const id = Number(task.id);
      const generation = Number(task.operation_generation);
      const attemptCount = Number(task.attempt_count) || 0;
      const desiredState = task.desired_state;
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(generation) || generation <= 0
        || !['grant', 'revoke'].includes(desiredState)
        || !/^\d{1,32}$/.test(String(task.guild_id))
        || !/^\d{17,20}$/.test(String(task.discord_user_id))
        || !/^\d{1,32}$/.test(String(task.kick_user_id))
        || !/^\d{1,32}$/.test(String(task.role_id))) {
        stats.errors++;
        logFn('Pominięto zadanie trwałej roli z nieprawidłowymi identyfikatorami.');
        continue;
      }
      stats.checked++;
      let claim;
      try {
        claim = await workerRequest('/api/role-grants/claim', jsonPost({ id, operation_generation: generation }));
      } catch (error) {
        if (Number(error?.status) === 409) continue;
        throw error;
      }
      if (!claim?.claimed || typeof claim.lease_token !== 'string') continue;
      const leaseToken = claim.lease_token;
      let heartbeatActive = true;
      let heartbeatInFlight = null;
      let heartbeatFailure = null;
      const heartbeatTimer = setInterval(() => {
        if (!heartbeatActive || heartbeatInFlight) return;
        heartbeatInFlight = workerRequest('/api/role-grants/heartbeat', jsonPost({
          id, operation_generation: generation, lease_token: leaseToken,
        })).then((result) => {
          if (!result?.renewed) throw Object.assign(new Error('Utracono lease zadania roli.'), { status: 409 });
        }).catch((error) => {
          heartbeatFailure = error;
          heartbeatActive = false;
          clearInterval(heartbeatTimer);
        }).finally(() => { heartbeatInFlight = null; });
      }, 20_000);
      heartbeatTimer.unref?.();
      const stopHeartbeat = async () => {
        heartbeatActive = false;
        clearInterval(heartbeatTimer);
        if (heartbeatInFlight) await heartbeatInFlight;
      };
      const assertLease = () => {
        if (heartbeatFailure) {
          const error = new Error('Przerwano zadanie po utracie heartbeat lease.');
          error.status = 409;
          error.cause = heartbeatFailure;
          throw error;
        }
      };
      // Server-side proof of ownership immediately before a Discord mutation. A local flag
      // is not enough: a frozen/paused process never runs its heartbeat timer, so it could
      // otherwise wake up after losing the lease and apply a stale grant.
      const confirmLease = async () => {
        assertLease();
        if (heartbeatInFlight) await heartbeatInFlight;
        assertLease();
        const confirmation = await workerRequest('/api/role-grants/heartbeat', jsonPost({
          id, operation_generation: generation, lease_token: leaseToken,
        }));
        if (!confirmation?.renewed) {
          throw Object.assign(new Error('Utracono lease zadania roli przed mutacją Discord.'), { status: 409 });
        }
      };
      const save = async (status, lastError = null, nextRetryAtMs = 0, leaseHoldMs = 0) => {
        await stopHeartbeat();
        assertLease();
        try {
          await workerRequest('/api/role-grants/result', jsonPost({
            id, operation_generation: generation, lease_token: leaseToken,
            status, last_error: lastError ? String(lastError).slice(0, 500) : null,
            next_retry_at_ms: nextRetryAtMs,
            lease_hold_ms: leaseHoldMs,
          }));
        } catch (error) {
          if (Number(error?.status) === 409 && leaseHoldMs === 0) {
            try {
              const released = await workerRequest('/api/role-grants/release-stale', jsonPost({
                id, operation_generation: generation, lease_token: leaseToken,
              }));
              if (released?.released) error.leaseReleased = true;
            } catch {
              // Older Workers do not expose this endpoint; the lease expires naturally.
            }
          }
          throw error;
        }
        if (status === 'retry' && leaseHoldMs > 0) scheduleWake?.(leaseHoldMs + 5_000);
      };

      try {
        const guild = await client.guilds.fetch(String(task.guild_id));
        const role = await guild.roles.fetch(String(task.role_id));
        if (!role) throw Object.assign(new Error('Unknown Role'), { code: 10011 });
        const botMember = await guild.members.fetchMe();
        if (!botMember.permissions.has(manageRolesPermission)) {
          throw Object.assign(new Error('Bot nie ma uprawnienia Manage Roles.'), { status: 403 });
        }
        if (role.managed || role.position >= botMember.roles.highest.position) {
          throw Object.assign(new Error('Rola jest zarządzana lub znajduje się ponad rolą bota.'), { status: 403 });
        }
        if (desiredState === 'grant' && hasUnsafeSubscriberRolePermissions(role, unsafeRolePermissions)) {
          throw Object.assign(new Error('Rola subskrybenta zawiera uprawnienia administracyjne lub moderacyjne; nadanie zablokowano.'), { status: 403 });
        }

        let member;
        try {
          member = await guild.members.fetch({ user: String(task.discord_user_id), force: true });
        } catch (error) {
          if (isUnknownGuildMemberError(error)) {
            if (desiredState === 'revoke') {
              await workerRequest('/api/role-grants/reconcile', jsonPost({
                guild_id: String(task.guild_id), discord_id: String(task.discord_user_id),
              }));
              await save('revoked');
              stats.removed++;
            } else {
              await save('retry', 'Użytkownik nie należy obecnie do serwera Discord.', Date.now() + 60 * 60_000);
            }
            continue;
          }
          throw error;
        }

        if (desiredState === 'grant') {
          const linked = await workerRequest(`/api/link?discord_id=${encodeURIComponent(String(task.discord_user_id))}`);
          if (String(linked?.kick_user_id || '') !== String(task.kick_user_id)) {
            // Reconcile zmieni generację na revoke, jeżeli relink/unlink jest już trwały.
            await workerRequest('/api/role-grants/reconcile', jsonPost({ guild_id: String(task.guild_id), discord_id: String(task.discord_user_id) }));
            await save('retry', 'Powiązanie Kick nie odpowiada zadaniu grant; wymagany ponowny reconcile.', Date.now() + 30_000);
            continue;
          }
          const sub = await checkSub(String(linked.username || ''), String(task.kick_user_id));
          if (sub?.status !== 'active') {
            await workerRequest('/api/role-grants/reconcile', jsonPost({ guild_id: String(task.guild_id), discord_id: String(task.discord_user_id) }));
            await save('retry', 'Subskrypcja nie ma wiarygodnego statusu active.', Date.now() + 30_000);
            continue;
          }
        }

        const desiredHasRole = desiredState === 'grant';
        let hasRole = member.roles.cache.has(String(task.role_id));
        const wasPresent = hasRole;
        if (hasRole !== desiredHasRole) {
          await confirmLease();
          try {
            if (desiredHasRole) await member.roles.add(role, 'Aktywna subskrypcja Kick — trwały rejestr');
            else await member.roles.remove(role, 'Odebranie roli — trwały rejestr KickSubChecker');
            assertLease();
          } catch (mutationError) {
            // Wynik REST może być niejednoznaczny. Zawsze odczytaj świeży stan przed retry.
            try {
              member = await guild.members.fetch({ user: String(task.discord_user_id), force: true });
              hasRole = member.roles.cache.has(String(task.role_id));
            } catch (verifyError) {
              if (isUnknownGuildMemberError(verifyError) && desiredState === 'revoke') {
                await workerRequest('/api/role-grants/reconcile', jsonPost({
                  guild_id: String(task.guild_id), discord_id: String(task.discord_user_id),
                }));
                await save('revoked');
                stats.removed++;
                continue;
              }
              if (isUnknownGuildMemberError(verifyError) && desiredState === 'grant') {
                await save('retry', 'Użytkownik opuścił serwer podczas nadawania roli.', Date.now() + 60 * 60_000);
                continue;
              }
              if (isAmbiguousDiscordMutationError(mutationError)) mutationError.roleMutationAmbiguous = true;
              throw mutationError;
            }
            if (hasRole !== desiredHasRole) {
              if (isAmbiguousDiscordMutationError(mutationError)) mutationError.roleMutationAmbiguous = true;
              throw mutationError;
            }
          }
        }

        // Re-read after every attempted mutation; cache state is not accepted as proof.
        try {
          member = await guild.members.fetch({ user: String(task.discord_user_id), force: true });
        } catch (verifyError) {
          if (isUnknownGuildMemberError(verifyError) && desiredState === 'revoke') {
            await workerRequest('/api/role-grants/reconcile', jsonPost({
              guild_id: String(task.guild_id), discord_id: String(task.discord_user_id),
            }));
            await save('revoked');
            stats.removed += wasPresent ? 1 : 0;
            continue;
          }
          if (isUnknownGuildMemberError(verifyError) && desiredState === 'grant') {
            await save('retry', 'Użytkownik opuścił serwer podczas nadawania roli.', Date.now() + 60 * 60_000);
            continue;
          }
          verifyError.roleMutationAmbiguous = true;
          throw verifyError;
        }
        hasRole = member.roles.cache.has(String(task.role_id));
        if (hasRole !== desiredHasRole) {
          const mismatch = new Error('Świeży odczyt Discord REST nie potwierdził oczekiwanego stanu roli.');
          mismatch.roleMutationAmbiguous = true;
          throw mismatch;
        }

        if (desiredState === 'grant') {
          const linked = await workerRequest(`/api/link?discord_id=${encodeURIComponent(String(task.discord_user_id))}`);
          const stillLinked = String(linked?.kick_user_id || '') === String(task.kick_user_id);
          const sub = stillLinked ? await checkSub(String(linked.username || ''), String(task.kick_user_id)) : null;
          if (!stillLinked || sub?.status !== 'active') {
            // Nie zostawiamy roli po wykryciu zmiany tożsamości/statusu po mutacji.
            await confirmLease();
            await member.roles.remove(role, 'Reconcile: konto/subskrypcja zmieniły się podczas nadawania');
            const verified = await guild.members.fetch({ user: String(task.discord_user_id), force: true });
            if (verified.roles.cache.has(String(task.role_id))) {
              throw new Error('Nie udało się potwierdzić odebrania nieaktualnej roli.');
            }
            await workerRequest('/api/role-grants/reconcile', jsonPost({ guild_id: String(task.guild_id), discord_id: String(task.discord_user_id) }));
            await save('retry', 'Stan konta zmienił się podczas nadawania; wykonano kompensacyjne revoke.', Date.now() + 30_000);
            continue;
          }
          // Reconcile before committing completion; a concurrent relink/expiry may have changed intent.
          await workerRequest('/api/role-grants/reconcile', jsonPost({ guild_id: String(task.guild_id), discord_id: String(task.discord_user_id) }));
          await save('granted');
          stats.added += wasPresent ? 0 : 1;
        } else {
          // Reconcile after revoke too: the same Kick identity may have been relinked while REST was in flight.
          await workerRequest('/api/role-grants/reconcile', jsonPost({ guild_id: String(task.guild_id), discord_id: String(task.discord_user_id) }));
          stats.removed += wasPresent ? 1 : 0;
          await save('revoked');
        }
      } catch (error) {
        await stopHeartbeat();
        if (Number(error?.status) === 409 && queueRestarts < 2) {
          // A newer D1 generation superseded this in-flight Discord mutation.
          // Re-read the queue from the beginning and apply the current intent immediately.
          restartQueue = true;
          if (!error?.leaseReleased) {
            try {
              const released = await workerRequest('/api/role-grants/release-stale', jsonPost({
                id, operation_generation: generation, lease_token: leaseToken,
              }));
              if (released?.released) error.leaseReleased = true;
            } catch {
              // Lease already expired, endpoint missing, or generation unchanged: it expires naturally.
            }
          }
          scheduleWake?.(error?.leaseReleased ? 1_000 : 125_000);
          await workerRequest('/api/role-grants/reconcile', jsonPost({ guild_id: String(task.guild_id), discord_id: String(task.discord_user_id) })).catch(() => {});
          logFn(`Zadanie roli #${id} zostało zastąpione nowszą generacją; kolejka zostanie ponownie odczytana.`);
          continue;
        }
        stats.errors++;
        // A revoke that cannot run because the bot temporarily lacks permissions/hierarchy must
        // stay retryable: 'failed' is terminal and would leave the role on the member (fail-open).
        const recoverableRevokePermission = desiredState === 'revoke' && isPermanentRoleError(error)
          && !isUnknownGuildError(error) && !isUnknownRoleError(error);
        if (isPermanentRoleError(error) && !recoverableRevokePermission) {
          await save('failed', error.message).catch(() => {});
          logFn(`Trwały błąd zadania roli #${id}: ${error.message}`);
        } else {
          const retryDelay = backoffMs(attemptCount, Math.max(retryAfterFromDiscord(error), recoverableRevokePermission ? 5 * 60_000 : 0));
          const leaseHoldMs = error?.roleMutationAmbiguous || isAmbiguousDiscordMutationError(error) ? 120_000 : 0;
          await save('retry', error.message, Date.now() + retryDelay, leaseHoldMs).catch((saveError) => {
            if (Number(saveError?.status) === 409) restartQueue = true;
          });
          logFn(`Ponowienie zadania roli #${id} za ${Math.ceil(retryDelay / 1000)} s: ${error.message}`);
        }
      }
    }
    if (restartQueue && queueRestarts < 2) {
      queueRestarts++;
      restartQueue = false;
      afterId = 0;
      pages = 0;
      continue;
    }
    if (!response.next_cursor) break;
    const next = Number(response.next_cursor);
    if (!Number.isSafeInteger(next) || next <= afterId) throw new Error('Worker zwrócił nieprawidłowy kursor kolejki ról.');
    afterId = next;
    pages++;
    if (pages >= 20) break;
  }
  logFn(`Trwała synchronizacja ról: sprawdzono ${stats.checked}, nadano ${stats.added}, zdjęto ${stats.removed}, błędów ${stats.errors}.`);
  return stats;
}

function createRoleSyncRunner({ client, loadConfig, workerRequest, checkSub, manageRolesPermission, unsafeRolePermissions = [] }) {
  if (!client || typeof loadConfig !== 'function' || typeof workerRequest !== 'function' ||
      typeof checkSub !== 'function' || manageRolesPermission == null || !Array.isArray(unsafeRolePermissions)) {
    throw new TypeError('createRoleSyncRunner wymaga client, loadConfig, workerRequest, checkSub i manageRolesPermission.');
  }

  let syncRunning = false;
  let durableWakeTimer = null;
  let durableWakeAt = 0;
  let syncRoles;

  const scheduleWake = (delayMs) => {
    const delay = Math.max(1_000, Math.min(300_000, Number(delayMs) || 0));
    const dueAt = Date.now() + delay;
    if (durableWakeTimer && durableWakeAt <= dueAt) return;
    if (durableWakeTimer) clearTimeout(durableWakeTimer);
    durableWakeAt = dueAt;
    durableWakeTimer = setTimeout(() => {
      durableWakeTimer = null;
      durableWakeAt = 0;
      if (syncRunning) {
        scheduleWake(5_000);
        return;
      }
      syncRoles().catch((error) => console.error('Zaplanowana synchronizacja ról nie powiodła się:', error));
    }, delay);
    durableWakeTimer.unref?.();
  };

  syncRoles = async function syncRoles(logFn = console.log) {
    if (syncRunning) return { checked: 0, added: 0, removed: 0, errors: 0, skipped: true };
    syncRunning = true;
    const stats = { checked: 0, added: 0, removed: 0, errors: 0 };
    let discordUnavailable = false;
    let workerUnavailable = false;

    try {
      const durableStats = await runDurableRoleQueue({
        client, workerRequest, checkSub, manageRolesPermission, unsafeRolePermissions, logFn, scheduleWake,
      });
      if (durableStats) return durableStats;

      const config = loadConfig();
      if (!config.guildId || !config.roleId) {
        logFn('Synchronizacja pominięta: skonfiguruj rolę komendą /config-rola.');
        return stats;
      }

      const guild = await withDependency('discord', () => client.guilds.fetch(config.guildId));
      const role = await withDependency('discord', () => guild.roles.fetch(config.roleId));
      const botMember = await withDependency('discord', () => guild.members.fetchMe());
      if (!botMember.permissions.has(manageRolesPermission)) {
        logFn('Synchronizacja przerwana: bot nie ma uprawnienia Zarządzanie rolami (Manage Roles).');
        stats.errors++;
        return stats;
      }
      if (role.managed || role.position >= botMember.roles.highest.position) {
        logFn(`Synchronizacja przerwana: rola „${role.name}” jest zarządzana przez integrację albo znajduje się na równi/wyżej niż najwyższa rola bota „${botMember.roles.highest.name}”. Przenieś rolę bota wyżej w ustawieniach serwera.`);
        stats.errors++;
        return stats;
      }

      const links = [];
      let cursor = null;
      let pageCount = 0;
      do {
        const params = new URLSearchParams({ limit: '100' });
        if (cursor) params.set('cursor', cursor);
        const linksResponse = await withDependency('worker', () => workerRequest(`/api/links?${params.toString()}`));
        if (!linksResponse || !Array.isArray(linksResponse.links)
          || (linksResponse.next_cursor != null && typeof linksResponse.next_cursor !== 'string')) {
          throw new Error('Worker zwrócił nieprawidłową stronę powiązań.');
        }
        links.push(...linksResponse.links);
        cursor = linksResponse.next_cursor || null;
        pageCount++;
        if (pageCount > 100) throw new Error('Lista powiązań przekroczyła limit 10 000 rekordów na jeden cykl synchronizacji.');
        if (cursor && linksResponse.links.length === 0) throw new Error('Worker zwrócił kursor bez rekordów; przerwano paginację.');
      } while (cursor);

      for (const link of links) {
        const discordId = String(link.discord_id || '');
        const username = String(link.username || '');
        const kickUserId = String(link.kick_user_id || '');
        if (!/^\d{17,20}$/.test(discordId) || (!/^[a-zA-Z0-9_-]{1,25}$/.test(username) && !/^\d{1,32}$/.test(kickUserId))) {
          stats.errors++;
          continue;
        }
        stats.checked++;

        try {
          const [dataResult, memberResult] = await Promise.allSettled([
            withDependency('worker', () => checkSub(username, kickUserId || null)),
            withDependency('discord', () => guild.members.fetch({ user: discordId, force: true })),
          ]);
          const transientFailure = getTransientSyncFailure(dataResult, memberResult);
          if (transientFailure) {
            stats.errors++;
            if (transientFailure.dependency === 'worker') {
              workerUnavailable = true;
              logFn(`Przerwano synchronizację: Cloudflare Worker jest chwilowo niedostępny (${transientFailure.error.message}).`);
            } else {
              discordUnavailable = true;
              logFn(`Przerwano synchronizację: Discord API jest chwilowo niedostępne (${transientFailure.error.message}).`);
            }
            break;
          }

          const fatalFailure = getFatalSyncFailure(dataResult, memberResult);
          if (fatalFailure) {
            stats.errors++;
            if (fatalFailure.dependency === 'worker') {
              workerUnavailable = true;
              logFn(`Przerwano synchronizację: Worker odrzuca żądania (HTTP ${fatalFailure.error.status || fatalFailure.error.statusCode || '401/403'}). Sprawdź BOT_API_SECRET i autoryzację.`);
            } else {
              discordUnavailable = true;
              logFn(`Przerwano synchronizację: Discord odmawia dostępu (HTTP ${fatalFailure.error.status || fatalFailure.error.statusCode || '403'}). Sprawdź uprawnienia bota i dostęp do serwera.`);
            }
            break;
          }

          if (dataResult.status === 'rejected') throw dataResult.reason;
          if (memberResult.status === 'rejected') {
            if (isUnknownGuildMemberError(memberResult.reason)) continue;
            throw memberResult.reason;
          }

          const data = dataResult.value;
          const member = memberResult.value;
          const hasRole = member.roles.cache.has(role.id);
          const status = resolveSubscriptionStatus(data);
          const action = decideRoleAction(status, hasRole);

          if (action === 'add' && hasUnsafeSubscriberRolePermissions(role, unsafeRolePermissions)) {
            stats.errors++;
            logFn(`Pominięto nadanie roli dla ${username}: rola zawiera uprawnienia administracyjne lub moderacyjne.`);
            continue;
          }

          if (action === 'add' || action === 'remove') {
            const latestStatus = resolveSubscriptionStatus(await withDependency('worker', () => checkSub(username, kickUserId || null)));
            if (!isStatusStillCurrent(action, latestStatus)) {
              logFn(`Pominięto zmianę roli dla ${username}: status subskrypcji zmienił się lub jest nieznany.`);
              continue;
            }
            // Ostatni odczyt tożsamości wykonujemy bezpośrednio przed mutacją,
            // aby ograniczyć okno wyścigu przy równoczesnym przepięciu konta Kick.
            const currentLink = await withDependency('worker', () => workerRequest(`/api/link?discord_id=${encodeURIComponent(discordId)}`));
            if (!isSameLinkedAccount(link, currentLink)) {
              logFn(`Pominięto zmianę roli dla ${username}: konto Kick zostało zmienione lub odłączone podczas synchronizacji.`);
              continue;
            }
            const mutation = await withDependency('discord', () => applyRoleMutation({
              mutate: () => action === 'add'
                ? member.roles.add(role, 'Aktywna subskrypcja Kick')
                : member.roles.remove(role, 'Potwierdzony brak aktywnej subskrypcji Kick'),
              fetchFreshMember: () => withDependency('discord', () => guild.members.fetch({ user: discordId, force: true })),
              roleId: role.id,
              desiredHasRole: action === 'add',
            }));
            if (mutation.status === 'unconfirmed') {
              discordUnavailable = true;
              stats.errors++;
              const verificationDetail = mutation.verificationError
                ? ` Nie udało się potwierdzić stanu: ${mutation.verificationError.message}.`
                : ' Świeży odczyt REST nie potwierdził oczekiwanego stanu roli.';
              logFn(`Przerwano synchronizację: wynik zmiany roli dla ${username} jest niejednoznaczny po timeoutcie.${verificationDetail}`);
              break;
            }
            if (action === 'add') stats.added++;
            else stats.removed++;
            if (mutation.status === 'applied_after_timeout') {
              logFn(`Discord zastosował zmianę roli dla ${username}, mimo utraconej odpowiedzi. Potwierdzono świeżym odczytem REST.`);
            }
          } else if (status === 'unknown') {
            logFn(`Pominięto zmianę roli dla ${username}: brak wiarygodnych danych o subskrypcji.`);
          }
        } catch (error) {
          if (error.dependency === 'worker' && (isTransientWorkerError(error) || isFatalWorkerError(error))) {
            workerUnavailable = true;
            stats.errors++;
            logFn(`Przerwano synchronizację: Cloudflare Worker jest niedostępny lub odrzuca żądania (${error.message}).`);
            break;
          }
          if (error.dependency === 'discord' && (isTransientDiscordError(error) || isFatalDiscordError(error))) {
            discordUnavailable = true;
            stats.errors++;
            logFn(`Przerwano synchronizację: Discord API jest niedostępne lub odmawia dostępu (${error.message}). Sprawdź uprawnienia bota.`);
            break;
          }
          if (!error.dependency && (isTransientWorkerError(error) || isFatalWorkerError(error))) {
            workerUnavailable = true;
            stats.errors++;
            logFn(`Przerwano synchronizację: Cloudflare Worker jest niedostępny lub odrzuca żądania (${error.message}).`);
            break;
          }
          if (!error.dependency && isFatalDiscordError(error)) {
            discordUnavailable = true;
            stats.errors++;
            logFn(`Przerwano synchronizację: Discord odmawia dostępu (${error.message}). Sprawdź uprawnienia bota.`);
            break;
          }
          stats.errors++;
          logFn(`Błąd synchronizacji ${username}: ${error.message}`);
        }
      }

      if (discordUnavailable || workerUnavailable) {
        logFn('Pozostałe konta zostaną sprawdzone przy następnej synchronizacji.');
      }
      logFn(`Synchronizacja: sprawdzono ${stats.checked}, nadano ${stats.added}, zdjęto ${stats.removed}, błędów ${stats.errors}.`);
      return stats;
    } catch (error) {
      stats.errors++;
      if (isUnknownGuildError(error)) {
        logFn('Synchronizacja przerwana: skonfigurowany serwer Discord nie istnieje lub bot utracił do niego dostęp (Unknown Guild).');
      } else if (isUnknownRoleError(error)) {
        logFn('Synchronizacja przerwana: skonfigurowana rola nie istnieje na serwerze (Unknown Role).');
      } else if (error.dependency === 'worker' && (isTransientWorkerError(error) || isFatalWorkerError(error))) {
        workerUnavailable = true;
        logFn(`Synchronizacja przerwana: Cloudflare Worker jest niedostępny lub odrzuca żądania (${error.message}). Sprawdź WORKER_URL i BOT_API_SECRET.`);
      } else if (error.dependency === 'discord' && (isTransientDiscordError(error) || isFatalDiscordError(error))) {
        discordUnavailable = true;
        logFn(`Synchronizacja przerwana: Discord API jest niedostępne lub odmawia dostępu (${error.message}). Sprawdź stan API, uprawnienia bota i konfigurację serwera.`);
      } else if (!error.dependency && (isTransientWorkerError(error) || isFatalWorkerError(error))) {
        workerUnavailable = true;
        logFn(`Synchronizacja przerwana: Cloudflare Worker jest niedostępny lub odrzuca żądania (${error.message}). Sprawdź WORKER_URL i BOT_API_SECRET.`);
      } else if (!error.dependency && (isTransientDiscordError(error) || isFatalDiscordError(error))) {
        discordUnavailable = true;
        logFn(`Synchronizacja przerwana: Discord API jest niedostępne lub odmawia dostępu (${error.message}). Sprawdź stan API, uprawnienia bota i konfigurację serwera.`);
      } else {
        logFn(`Synchronizacja przerwana: ${error.message}`);
      }
      return stats;
    } finally {
      syncRunning = false;
    }
  };
  return syncRoles;
}

module.exports = { createRoleSyncRunner };
