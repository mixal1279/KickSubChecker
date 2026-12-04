'use strict';

function discordCode(error) {
  return Number(error?.code ?? error?.rawError?.code ?? 0);
}
function isUnknownMember(error) { return discordCode(error) === 10007; }
function isUnknownRole(error) { return discordCode(error) === 10011; }

function createRoleGrantReconciler({
  client, loadConfig, workerRequest, manageRolesPermission,
}) {
  if (!client || typeof loadConfig !== 'function' || typeof workerRequest !== 'function'
    || manageRolesPermission == null) {
    throw new TypeError('createRoleGrantReconciler wymaga client, loadConfig, workerRequest i manageRolesPermission.');
  }
  let running = false;

  async function complete(job, action, extra = {}) {
    return workerRequest(`/api/role-grants/${encodeURIComponent(job.grant_id)}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lease_token: job.lease_token, action, ...extra }),
    });
  }

  async function retry(job, error) {
    const attempt = Math.max(1, Number(job.attempt_count) || 1);
    const exponentialDelay = Math.min(15 * 60_000, 15_000 * (2 ** Math.min(attempt - 1, 6)));
    const status = Number(error?.status ?? error?.statusCode ?? error?.httpStatus ?? 0);
    // discord.js exposes retryAfter in milliseconds; raw Discord API payloads
    // expose retry_after in seconds. Respect either form, with a small safety margin.
    const retryAfterMs = Number.isFinite(Number(error?.retryAfter))
      ? Number(error.retryAfter)
      : Number.isFinite(Number(error?.rawError?.retry_after))
        ? Number(error.rawError.retry_after) * 1000
        : Number.isFinite(Number(error?.retry_after))
          ? Number(error.retry_after) * 1000
          : Number.isFinite(Number(error?.headers?.['retry-after']))
            ? Number(error.headers['retry-after']) * 1000
            : null;
    const delay = status === 429 && retryAfterMs != null
      ? Math.min(60 * 60_000, Math.max(1_000, Math.ceil(retryAfterMs + 250)))
      : exponentialDelay;
    try {
      await complete(job, 'retry', {
        reason: String(error?.message || error || 'Unconfirmed Discord role operation').slice(0, 500),
        retry_after_ms: delay,
      });
    } catch {}
  }

  async function processJob(job, config, stats, logFn) {
    if (!job || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(job.grant_id || ''))
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(job.lease_token || ''))
      || !/^\d{17,20}$/.test(String(job.guild_id || ''))
      || !/^\d{17,20}$/.test(String(job.discord_user_id || ''))
      || !/^\d{17,20}$/.test(String(job.role_id || ''))
      || !/^\d{1,32}$/.test(String(job.kick_user_id || ''))
      || !['pending_grant', 'pending_revoke'].includes(job.status)) {
      throw new Error('Worker zwrócił nieprawidłowe zadanie ledgeru ról.');
    }
    // Revocations are authorized by the durable ledger, not today's local config.
    // New grants still require an exact match with an available local configuration.
    if (job.status === 'pending_grant'
      && (!config?.guildId || !config?.roleId
        || job.guild_id !== config.guildId || job.role_id !== config.roleId)) {
      await retry(job, new Error('Pending grant does not match an available local Discord guild/role configuration.'));
      stats.errors++;
      return;
    }

    let guild;
    let role;
    let member;
    guild = await client.guilds.fetch(job.guild_id);

    try {
      role = await guild.roles.fetch(job.role_id);
    } catch (error) {
      if (isUnknownRole(error) && job.status === 'pending_revoke') {
        await complete(job, 'revoked');
        stats.removed++;
        return;
      }
      if (isUnknownRole(error) && job.status === 'pending_grant') {
        await complete(job, 'blocked', { reason: 'Configured Discord role no longer exists.' });
        return;
      }
      throw error;
    }
    if (!role) {
      if (job.status === 'pending_revoke') {
        await complete(job, 'revoked');
        stats.removed++;
      } else {
        await complete(job, 'blocked', { reason: 'Configured Discord role no longer exists.' });
      }
      return;
    }

    try {
      member = await guild.members.fetch({ user: job.discord_user_id, force: true });
    } catch (error) {
      if (isUnknownMember(error)) {
        if (job.status === 'pending_revoke') {
          await complete(job, 'revoked');
          stats.removed++;
        } else {
          await complete(job, 'blocked', { reason: 'Discord member is no longer in the guild.' });
        }
        return;
      }
      throw error;
    }

    const hasRole = member.roles.cache.has(job.role_id);
    const needsMutation = job.status === 'pending_grant' ? !hasRole : hasRole;
    if (needsMutation) {
      const botMember = await guild.members.fetchMe();
      if (!botMember.permissions.has(manageRolesPermission)
        || role.managed || role.position >= botMember.roles.highest.position) {
        await retry(job, new Error('Bot cannot manage the configured Discord role.'));
        stats.errors++;
        return;
      }
    }
    if (job.status === 'pending_grant') {
      // Existing role cannot be adopted: it may have been assigned manually.
      if (hasRole) {
        await complete(job, 'blocked', { reason: 'Role existed before a confirmed bot grant.' });
        logFn(`Zablokowano grant ${job.grant_id}: rola istniała przed potwierdzonym nadaniem przez bota.`);
        return;
      }
      try {
        await member.roles.add(job.role_id, 'KickSubChecker: verified Kick subscription grant');
      } catch (mutationError) {
        // A rejected/ambiguous mutation cannot prove ownership. If the role is now
        // present, preserve it as blocked rather than risk later removing a manual grant.
        try {
          const fresh = await guild.members.fetch({ user: job.discord_user_id, force: true });
          if (fresh.roles.cache.has(job.role_id)) {
            await complete(job, 'blocked', {
              reason: 'Discord add response was not confirmed; role ownership remains ambiguous.',
            });
            return;
          }
        } catch (verifyError) {
          await retry(job, verifyError);
          stats.errors++;
          return;
        }
        await retry(job, mutationError);
        stats.errors++;
        return;
      }
      const fresh = await guild.members.fetch({ user: job.discord_user_id, force: true });
      if (!fresh.roles.cache.has(job.role_id)) {
        await retry(job, new Error('Discord did not confirm the role after add.'));
        stats.errors++;
        return;
      }
      const result = await complete(job, 'granted');
      if (result.grant?.status === 'active') stats.added++;
      else if (result.grant?.status === 'pending_revoke') {
        // Link/subscription changed while Discord was processing the grant.
        // Ownership was confirmed; next queue pass will remove this exact role.
        logFn(`Grant ${job.grant_id} wymaga natychmiastowego odebrania po zmianie stanu subskrypcji lub powiązania.`);
      }
      return;
    }

    // Only a previously confirmed active ledger row can reach pending_revoke.
    if (hasRole) {
      await member.roles.remove(job.role_id, 'KickSubChecker: revoke previously bot-owned role');
      const fresh = await guild.members.fetch({ user: job.discord_user_id, force: true });
      if (fresh.roles.cache.has(job.role_id)) {
        await retry(job, new Error('Discord still reports the role after removal.'));
        stats.errors++;
        return;
      }
    }
    await complete(job, 'revoked');
    stats.removed++;
  }

  return async function reconcileRoles(logFn = console.log) {
    if (running) return { checked: 0, added: 0, removed: 0, errors: 0, skipped: true };
    running = true;
    const stats = { checked: 0, added: 0, removed: 0, errors: 0 };
    try {
      const config = loadConfig() || {};
      const hasLocalConfig = Boolean(config.guildId && config.roleId);
      let configuredRole = null;
      if (hasLocalConfig) {
        const guild = await client.guilds.fetch(config.guildId);
        try {
          configuredRole = await guild.roles.fetch(config.roleId);
        } catch (error) {
          if (!isUnknownRole(error)) throw error;
        }
        if (!configuredRole) {
          logFn('Skonfigurowana rola nie istnieje; pomijam nowe granty, ale nadal rozliczam oczekujące odebrania.');
        }
      } else {
        logFn('Brak lokalnej konfiguracji roli; pomijam nowe granty, ale nadal rozliczam oczekujące odebrania z ledgeru.');
      }

      // Ensure new grants only while a valid local guild/role config exists.
      // Always run the revoke queue: its durable ledger contains the original guild
      // and role IDs, so local config loss must not strand bot-owned roles.
      if (configuredRole) {
        let cursor = null;
        let pageCount = 0;
        do {
          const params = new URLSearchParams({ limit: '100' });
          if (cursor) params.set('cursor', cursor);
          const page = await workerRequest(`/api/links?${params.toString()}`);
          if (!page || !Array.isArray(page.links)
            || (page.next_cursor != null && typeof page.next_cursor !== 'string')) {
            throw new Error('Worker zwrócił nieprawidłową stronę powiązań.');
          }
          for (const link of page.links) {
            const discordId = String(link.discord_id || '');
            const kickId = String(link.kick_user_id || '');
            if (!/^\d{17,20}$/.test(discordId) || !/^\d{1,32}$/.test(kickId)) {
              stats.errors++;
              continue;
            }
            stats.checked++;
            await workerRequest('/api/role-grants/ensure', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ discord_id: discordId, kick_user_id: kickId }),
            });
          }
          cursor = page.next_cursor || null;
          pageCount++;
          if (cursor && page.links.length === 0) throw new Error('Worker zwrócił pustą stronę z kursorem.');
          if (pageCount > 100) throw new Error('Przekroczono limit stron powiązań na jeden cykl.');
        } while (cursor);
      }

      await workerRequest('/api/role-grants/prepare', { method: 'POST' });
      for (let count = 0; count < 100; count++) {
        const claim = await workerRequest('/api/role-grants/claim', { method: 'POST' });
        const job = claim?.job;
        if (!job) break;
        try {
          await processJob(job, config, stats, logFn);
        } catch (error) {
          stats.errors++;
          await retry(job, error);
          logFn(`Nie udało się rozliczyć grantu ${job.grant_id}: ${error.message}`);
        }
      }
      logFn(`Ledger ról: sprawdzono ${stats.checked}, nadano ${stats.added}, zdjęto ${stats.removed}, błędów ${stats.errors}.`);
      return stats;
    } catch (error) {
      stats.errors++;
      logFn(`Synchronizacja ledgeru ról przerwana: ${error.message}`);
      return stats;
    } finally {
      running = false;
    }
  };
}

module.exports = { createRoleGrantReconciler };
