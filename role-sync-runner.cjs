'use strict';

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

function createRoleSyncRunner({ client, loadConfig, workerRequest, checkSub, manageRolesPermission }) {
  if (!client || typeof loadConfig !== 'function' || typeof workerRequest !== 'function' ||
      typeof checkSub !== 'function' || manageRolesPermission == null) {
    throw new TypeError('createRoleSyncRunner wymaga client, loadConfig, workerRequest, checkSub i manageRolesPermission.');
  }

  let syncRunning = false;

  return async function syncRoles(logFn = console.log) {
    if (syncRunning) return { checked: 0, added: 0, removed: 0, errors: 0, skipped: true };
    syncRunning = true;
    const stats = { checked: 0, added: 0, removed: 0, errors: 0 };
    let discordUnavailable = false;
    let workerUnavailable = false;

    try {
      const config = loadConfig();
      if (!config.guildId || !config.roleId) {
        logFn('Synchronizacja pominięta: skonfiguruj rolę komendą /config-rola.');
        return stats;
      }

      const guild = await client.guilds.fetch(config.guildId);
      const role = await guild.roles.fetch(config.roleId);
      const botMember = await guild.members.fetchMe();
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
        const linksResponse = await workerRequest(`/api/links?${params.toString()}`);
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
            checkSub(username, kickUserId || null),
            guild.members.fetch({ user: discordId, force: true }),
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

          if (action === 'add' || action === 'remove') {
            const latestStatus = resolveSubscriptionStatus(await checkSub(username, kickUserId || null));
            if (!isStatusStillCurrent(action, latestStatus)) {
              logFn(`Pominięto zmianę roli dla ${username}: status subskrypcji zmienił się lub jest nieznany.`);
              continue;
            }
            // Ostatni odczyt tożsamości wykonujemy bezpośrednio przed mutacją,
            // aby ograniczyć okno wyścigu przy równoczesnym przepięciu konta Kick.
            const currentLink = await workerRequest(`/api/link?discord_id=${encodeURIComponent(discordId)}`);
            if (!isSameLinkedAccount(link, currentLink)) {
              logFn(`Pominięto zmianę roli dla ${username}: konto Kick zostało zmienione lub odłączone podczas synchronizacji.`);
              continue;
            }
            const mutation = await applyRoleMutation({
              mutate: () => action === 'add'
                ? member.roles.add(role, 'Aktywna subskrypcja Kick')
                : member.roles.remove(role, 'Potwierdzony brak aktywnej subskrypcji Kick'),
              fetchFreshMember: () => guild.members.fetch({ user: discordId, force: true }),
              roleId: role.id,
              desiredHasRole: action === 'add',
            });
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
          if (isTransientWorkerError(error) || isFatalWorkerError(error)) {
            workerUnavailable = true;
            stats.errors++;
            logFn(`Przerwano synchronizację: Cloudflare Worker jest niedostępny lub odrzuca żądania (${error.message}).`);
            break;
          }
          if (isFatalDiscordError(error)) {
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
      } else if (isTransientWorkerError(error) || isFatalWorkerError(error)) {
        workerUnavailable = true;
        logFn(`Synchronizacja przerwana: Cloudflare Worker jest niedostępny lub odrzuca żądania (${error.message}). Sprawdź WORKER_URL i BOT_API_SECRET.`);
      } else if (isTransientDiscordError(error) || isFatalDiscordError(error)) {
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
}

module.exports = { createRoleSyncRunner };
