/**
 * Kick Sub Checker — Discord bot (Node.js 18+)
 * OAuth account linking is handled by the Cloudflare Worker.
 */
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
  EmbedBuilder, PermissionFlagsBits, ButtonBuilder, ActionRowBuilder, ButtonStyle
} = require('discord.js');
const { createRoleSyncRunner } = require('./role-sync-runner.cjs');
const { CommandCooldowns } = require('./command-cooldowns.cjs');
const { actorCanConfigureRole, hasUnsafeSubscriberRolePermissions } = require('./discord-role-policy.cjs');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const SYNC_INTERVAL_MS = 10 * 60 * 1000;
const USERNAME_RE = /^[a-zA-Z0-9_-]{1,25}$/;
const UNSAFE_SUBSCRIBER_ROLE_PERMISSIONS = [
  PermissionFlagsBits.CreateInstantInvite,
  PermissionFlagsBits.MentionEveryone,
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageGuildExpressions,
  PermissionFlagsBits.CreateGuildExpressions,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageNicknames,
  PermissionFlagsBits.ManageEvents,
  PermissionFlagsBits.ManageThreads,
  PermissionFlagsBits.ViewAuditLog,
];

const commandCooldowns = new CommandCooldowns({
  'sprawdz-suba': 5_000,
  'moj-status': 5_000,
  'polacz-konto': 60_000,
  'odlacz-konto': 60_000,
  'sprawdz-teraz': 30_000,
});

async function odmowJesliCooldown(interaction) {
  const remaining = commandCooldowns.check(interaction.commandName, interaction.user.id);
  if (remaining <= 0) return false;
  await interaction.reply({
    content: `Ta komenda ma chwilowy limit. Spróbuj ponownie za ${Math.ceil(remaining / 1000)} s.`,
    ephemeral: true,
  });
  return true;
}

function requireEnv(names) {
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`Brak wymaganych zmiennych środowiskowych: ${missing.join(', ')}`);
}
function loadConfig() {
  try {
    const value = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { guildId: value.guildId || null, roleId: value.roleId || null };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Nie można odczytać config.json:', error.message);
    return { guildId: null, roleId: null };
  }
}
function saveConfig(config) {
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const commands = [
  new SlashCommandBuilder().setName('sprawdz-suba').setDescription('Sprawdza aktywną subskrypcję na kanale Kick')
    .addStringOption(o => o.setName('nick').setDescription('Nick użytkownika na Kicku').setRequired(true)),
  new SlashCommandBuilder().setName('polacz-konto').setDescription('Bezpiecznie połącz swoje konto Kick przez OAuth'),
  new SlashCommandBuilder().setName('odlacz-konto').setDescription('Odłącza Twoje konto Kick i kolejkuje odebranie roli'),
  new SlashCommandBuilder().setName('moj-status').setDescription('Sprawdza status subskrypcji połączonego konta Kick'),
  new SlashCommandBuilder().setName('config-rola').setDescription('(Admin) Ustawia rolę aktywnych subskrybentów')
    .addRoleOption(o => o.setName('rola').setDescription('Rola nadawana subskrybentom').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),
  new SlashCommandBuilder().setName('sprawdz-teraz').setDescription('(Admin) Uruchamia synchronizację ról')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),
].map(c => c.toJSON());

async function workerRequest(route, options = {}) {
  const configuredBase = process.env.WORKER_URL?.trim();
  const botApiSecret = process.env.BOT_API_SECRET?.trim();
  if (!configuredBase) throw new Error('Nie ustawiono WORKER_URL.');
  if (!botApiSecret) throw new Error('Nie ustawiono BOT_API_SECRET.');
  let parsedBase;
  try {
    parsedBase = new URL(configuredBase);
  } catch {
    throw new Error('WORKER_URL musi być poprawnym adresem HTTPS.');
  }
  if (parsedBase.protocol !== 'https:' || parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash) {
    throw new Error('WORKER_URL musi używać HTTPS i nie może zawierać danych logowania, query ani fragmentu URL.');
  }
  const base = parsedBase.toString().replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`${base}${route}`, {
      ...options,
      signal: controller.signal,
      headers: { Authorization: `Bearer ${botApiSecret}`, ...(options.headers || {}) },
    });
    const text = await response.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text }; }
    if (!response.ok) {
      const error = new Error(body.error || body.message || `Worker zwrócił HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return body;
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('Przekroczono limit czasu połączenia z Workerem.');
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }
    throw error;
  } finally { clearTimeout(timeout); }
}
async function checkSub(username, userId = null) {
  const nick = String(username || '').trim().replace(/^@/, '');
  const id = userId == null ? '' : String(userId).trim();
  if (id && !/^[0-9]{1,32}$/.test(id)) throw new Error('Nieprawidłowy ID użytkownika Kick.');
  const poprawnyNick = USERNAME_RE.test(nick) ? nick : '';
  if (!id && !poprawnyNick) throw new Error('Nieprawidłowy nick Kick. Użyj 1–25 liter, cyfr, podkreśleń lub myślników.');
  const params = new URLSearchParams();
  if (id) params.set('user_id', id);
  if (poprawnyNick) params.set('username', poprawnyNick);
  return workerRequest(`/api/check?${params.toString()}`);
}
async function getLinkedAccounts() {
  const response = await workerRequest('/api/links');
  if (!response || !Array.isArray(response.links)) {
    throw new Error('Worker zwrócił nieprawidłową listę powiązań.');
  }
  return response;
}

const syncRoles = createRoleSyncRunner({
  client,
  loadConfig,
  workerRequest,
  checkSub,
  manageRolesPermission: PermissionFlagsBits.ManageRoles,
  unsafeRolePermissions: UNSAFE_SUBSCRIBER_ROLE_PERMISSIONS,
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.commandName === 'sprawdz-suba') {
      if (await odmowJesliCooldown(interaction)) return;
      await interaction.deferReply({ ephemeral: true });
      const nick = interaction.options.getString('nick', true);
      const data = await checkSub(nick);
      const status = data.status === 'active' || data.status === 'inactive'
        ? data.status
        : (data.subscribed === true ? 'active' : 'unknown');
      const expires = data.expires_at ? new Date(data.expires_at) : null;
      const validExpiry = expires && Number.isFinite(expires.getTime());
      const description = status === 'active'
        ? `Aktywna subskrypcja${validExpiry ? ` (wygasa <t:${Math.floor(expires.getTime() / 1000)}:R>)` : '.'}`
        : status === 'inactive'
          ? 'Potwierdzony brak aktywnej subskrypcji.'
          : 'Nieznany status — brak rekordu lub wiarygodnych danych z webhooków.';
      const embed = new EmbedBuilder().setTitle(`Status suba: ${data.username || nick}`)
        .setColor(status === 'active' ? 0x22c55e : status === 'inactive' ? 0xef4444 : 0x9ca3af)
        .setDescription(description);
      await interaction.editReply({ embeds: [embed] });
    } else if (interaction.commandName === 'polacz-konto') {
      if (await odmowJesliCooldown(interaction)) return;
      await interaction.deferReply({ ephemeral: true });
      const result = await workerRequest('/api/link/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ discord_id: interaction.user.id }) });
      await interaction.editReply(`Aby potwierdzić własność konta Kick, otwórz ten link i zaloguj się na swoje konto:
${result.url}

Link wygaśnie po 10 minutach. Nick wpisany ręcznie nie wystarczy do uzyskania roli.`);
    } else if (interaction.commandName === 'odlacz-konto') {
      if (await odmowJesliCooldown(interaction)) return;
      await interaction.deferReply({ ephemeral: true });
      const suffix = interaction.id;
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`unlink-confirm:${suffix}`).setLabel('Tak, odłącz konto').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`unlink-cancel:${suffix}`).setLabel('Anuluj').setStyle(ButtonStyle.Secondary),
      );
      const prompt = await interaction.editReply({
        content: 'Czy na pewno chcesz odłączyć swoje konto Kick? Powiązanie zostanie usunięte, a odebranie roli zapisane w trwałej kolejce. Jeśli Discord API będzie niedostępne, zadanie pozostanie do ponowienia.',
        components: [row],
      });
      const confirmation = await prompt.awaitMessageComponent({
        time: 30_000,
        filter: (component) => component.user.id === interaction.user.id
          && (component.customId === `unlink-confirm:${suffix}` || component.customId === `unlink-cancel:${suffix}`),
      }).catch(() => null);
      if (!confirmation) {
        await interaction.editReply({ content: 'Potwierdzenie wygasło. Konto nie zostało odłączone.', components: [] });
        return;
      }
      await confirmation.deferUpdate();
      if (confirmation.customId.startsWith('unlink-cancel:')) {
        await interaction.editReply({ content: 'Anulowano. Konto pozostaje połączone.', components: [] });
        return;
      }
      let result;
      try {
        result = await workerRequest('/api/link/unlink', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ discord_id: interaction.user.id, actor_id: interaction.user.id }),
        });
      } catch (error) {
        if (Number(error?.status) === 409) {
          await interaction.editReply({
            content: 'Powiązanie Kick zmieniło się w trakcie odłączania. Nie usunąłem nowszego połączenia. Uruchom ponownie /odlacz-konto, jeśli nadal chcesz je odłączyć.',
            components: [],
          });
          return;
        }
        throw error;
      }
      await interaction.editReply({
        content: result.unlinked
          ? 'Konto Kick zostało odłączone. Odebranie roli zapisano w trwałej kolejce i zostanie potwierdzone przez Discord REST.'
          : 'Worker nie potwierdził odłączenia konta.',
        components: [],
      });
    } else if (interaction.commandName === 'moj-status') {
      if (await odmowJesliCooldown(interaction)) return;
      await interaction.deferReply({ ephemeral: true });
      const linked = await workerRequest(`/api/link?discord_id=${encodeURIComponent(interaction.user.id)}`);
      if (!linked.username) { await interaction.editReply('Nie masz zweryfikowanego konta Kick. Użyj `/polacz-konto`.'); return; }
      const data = await checkSub(linked.username, linked.kick_user_id);
      const status = data.status === 'active' || data.status === 'inactive'
        ? data.status
        : (data.subscribed === true ? 'active' : 'unknown');
      const expiry = data.expires_at ? new Date(data.expires_at) : null;
      const validExpiry = expiry && Number.isFinite(expiry.getTime());
      await interaction.editReply(status === 'active'
        ? `Masz aktywnego suba jako **${data.username || linked.username}**${validExpiry ? ` do <t:${Math.floor(expiry.getTime() / 1000)}:R>` : ''}.`
        : status === 'inactive'
          ? `Konto **${linked.username}** jest połączone, ale potwierdzono brak aktywnej subskrypcji.`
          : `Konto **${linked.username}** jest połączone, ale bot nie ma jeszcze wiarygodnych danych o statusie subskrypcji. Rola nie zostanie zdjęta z tego powodu.`);
    } else if (interaction.commandName === 'config-rola') {
      if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)) {
        await interaction.reply({ content: 'Ta komenda wymaga uprawnienia Zarządzanie rolami.', ephemeral: true }); return;
      }
      const selectedRole = interaction.options.getRole('rola', true);
      const [role, actorMember, botMember] = await Promise.all([
        interaction.guild.roles.fetch(selectedRole.id),
        interaction.guild.members.fetch(interaction.user.id),
        interaction.guild.members.fetchMe(),
      ]);
      if (!role) {
        await interaction.reply({ content: 'Wybrana rola już nie istnieje. Wybierz ją ponownie.', ephemeral: true }); return;
      }
      if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
        await interaction.reply({ content: 'Bot nie ma uprawnienia Zarządzanie rolami na tym serwerze.', ephemeral: true }); return;
      }
      if (role.id === interaction.guildId || role.managed || role.position >= botMember.roles.highest.position) {
        await interaction.reply({ content: 'Nie mogę zarządzać tą rolą. Wybierz rolę zwykłą, niezarządzaną i niższą od najwyższej roli bota.', ephemeral: true }); return;
      }
      if (!actorCanConfigureRole({
        actorId: interaction.user.id,
        guildOwnerId: interaction.guild.ownerId,
        rolePosition: role.position,
        actorHighestRolePosition: actorMember.roles.highest.position,
      })) {
        await interaction.reply({ content: 'Nie możesz konfigurować roli znajdującej się na równi lub wyżej od Twojej najwyższej roli.', ephemeral: true }); return;
      }
      if (hasUnsafeSubscriberRolePermissions(role, UNSAFE_SUBSCRIBER_ROLE_PERMISSIONS)) {
        await interaction.reply({ content: 'Ta rola zawiera uprawnienia administracyjne lub moderacyjne. Wybierz rolę przeznaczoną wyłącznie dla subskrybentów.', ephemeral: true }); return;
      }
      try {
        await workerRequest('/api/guild-config/role', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            guild_id: interaction.guildId, role_id: role.id, actor_id: interaction.user.id,
          }),
        });
        await interaction.reply({
          content: 'Rola **' + role.name + '** została zapisana dla tego serwera w trwałej konfiguracji D1. Synchronizacja obejmuje wszystkie skonfigurowane serwery.',
          ephemeral: true,
        });
      } catch (error) {
        if (Number(error?.status) !== 404) throw error;
        const obecna = loadConfig();
        if (obecna.guildId && obecna.guildId !== interaction.guildId) {
          throw new Error('Tryb legacy obsługuje jeden serwer. Włącz D1, aby skonfigurować wiele serwerów.');
        }
        saveConfig({ ...obecna, guildId: interaction.guildId, roleId: role.id });
        await interaction.reply({
          content: 'Rola **' + role.name + '** została ustawiona lokalnie w trybie legacy. Tryb D1 obsługuje wiele serwerów.',
          ephemeral: true,
        });
      }
    } else if (interaction.commandName === 'sprawdz-teraz') {
      if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)) {
        await interaction.reply({ content: 'Ta komenda wymaga uprawnienia Zarządzanie rolami.', ephemeral: true }); return;
      }
      if (await odmowJesliCooldown(interaction)) return;
      await interaction.deferReply({ ephemeral: true });
      const stats = await syncRoles();
      await interaction.editReply(`Sprawdzono: ${stats.checked} | Nadano: ${stats.added} | Zdjęto: ${stats.removed} | Błędów: ${stats.errors}${stats.skipped ? ' | Synchronizacja już trwa.' : ''}`);
    }
  } catch (error) {
    console.error(`Błąd komendy ${interaction.commandName}:`, error);
    const message = `Nie udało się wykonać komendy: ${error.message}`.slice(0, 1900);
    if (interaction.deferred || interaction.replied) await interaction.editReply(message).catch(() => {});
    else await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
  }
});

client.on('guildMemberAdd', (member) => {
  void (async () => {
    try {
      await workerRequest('/api/role-grants/wake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guild_id: member.guild.id, discord_id: member.id }),
      });
      setTimeout(() => void syncRoles(), 1_500);
    } catch (error) {
      // KV/legacy deployments do not expose the durable wake endpoint.
      if (Number(error?.status) !== 404) {
        console.error('Nie udało się wznowić grantów po ponownym dołączeniu użytkownika:', error.message);
      }
    }
  })();
});

client.once('clientReady', () => {
  console.log(`Zalogowano jako ${client.user.tag}`);
  setTimeout(() => void syncRoles(), 15_000);
  setInterval(() => void syncRoles(), SYNC_INTERVAL_MS);
});

process.on('unhandledRejection', error => console.error('Nieobsłużony Promise rejection:', error));
process.on('uncaughtException', error => { console.error('Nieobsłużony wyjątek:', error); process.exit(1); });

(async () => {
  requireEnv(['DISCORD_TOKEN', 'DISCORD_CLIENT_ID', 'WORKER_URL', 'BOT_API_SECRET']);
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(process.env.DISCORD_CLIENT_ID), { body: commands });
  console.log('Zarejestrowano slash-komendy globalne.');
  await client.login(process.env.DISCORD_TOKEN);
})().catch(error => { console.error('Nie udało się uruchomić bota:', error.message); process.exit(1); });
