const { ApplicationCommandOptionType, MessageFlags, PermissionFlagsBits: P, SlashCommandBuilder } = require('discord.js');
const { config } = require('../src/config');

function getAccess(interaction) {
  const roles = interaction.member.roles.cache;
  const permissions = interaction.memberPermissions;
  const moderator = roles.has(config.discord.moderatorRoleId);
  const administrator = interaction.member.permissions.has(P.Administrator);
  const configuredAdmin = config.discord.adminRoleIds.some(id => roles.has(id));
  const minimumRole = interaction.guild.roles.cache.get(config.discord.moderatorRoleId);

  return {
    antyspam: () => permissions.has(P.Administrator),
    reactionroles: () => permissions.has(P.Administrator),
    banuj: () => administrator || configuredAdmin,
    banczasowy: () => administrator || configuredAdmin,
    wykop: () => administrator || configuredAdmin,
    przerwa: () => administrator || configuredAdmin || moderator,
    wycisz: () => administrator || configuredAdmin || moderator,
    temprole: () => minimumRole && roles.some(role => role.position >= minimumRole.position),
    tipmanual: () => moderator,
    viproom: () => config.vipRoom.allowedRoleIds.some(id => roles.has(id)),
    'loteria start': () => interaction.member.permissions.has(P.ManageMessages),
    'loteria losuj': () => interaction.member.permissions.has(P.ManageMessages),
    'loteria reset': () => interaction.member.permissions.has(P.ManageMessages),
    topmiesiac: () => permissions.has(P.Administrator) || configuredAdmin || moderator,
    'muzyka panel': () => permissions.has(P.ManageGuild),
    'muzyka ustaw': () => permissions.has(P.ManageGuild),
    'topka odswiez': () => interaction.member.permissions.has(P.ManageMessages)
  };
}

function* entries(command, path = command.name) {
  const subcommands = command.options?.filter(option =>
    option.type === ApplicationCommandOptionType.Subcommand ||
    option.type === ApplicationCommandOptionType.SubcommandGroup
  );
  if (!subcommands?.length) {
    yield [path, command.description];
    return;
  }
  for (const subcommand of subcommands) {
    yield* entries(subcommand, `${path} ${subcommand.name}`);
  }
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('pomoc')
    .setDescription('Pokazuje komendy bota dostępne dla Ciebie')
    .setDMPermission(false),

  async execute(interaction) {
    const access = getAccess(interaction);
    const sections = { public: [], staff: [], admin: [], roles: [] };

    for (const { data } of interaction.client.commands.values()) {
      const command = data.toJSON();
      const required = BigInt(command.default_member_permissions ?? 0);
      if (required && !interaction.memberPermissions.has(required)) continue;
      if (command.name === 'reactionroles' && interaction.guildId !== config.discord.guildId) continue;

      for (const [path, description] of entries(command)) {
        if (access[command.name] && !access[command.name]()) continue;
        if (path !== command.name && access[path] && !access[path]()) continue;

        const section = required === P.Administrator ? 'admin'
          : command.name === 'viproom' ? 'roles'
          : required || access[command.name] || access[path] ? 'staff'
          : 'public';
        const channelHint = path === 'szukam' ? ` (na <#${config.search.allowedChannelId}>)` : '';
        sections[section].push(`**\`/${path}\`** — ${description}${channelHint}`);
      }
    }

    const headings = {
      public: 'Dla wszystkich',
      staff: 'Moderacja i zarządzanie',
      admin: 'Administracja',
      roles: 'Dodatkowe role'
    };
    const pages = ['**Komendy dostępne według Twoich ról i uprawnień**'];
    for (const [section, lines] of Object.entries(sections)) {
      if (!lines.length) continue;
      let heading = `\n\n**${headings[section]}**`;
      for (const line of lines.sort((a, b) => a.localeCompare(b, 'pl'))) {
        if (pages.at(-1).length + heading.length + line.length + 1 > 1900) {
          pages.push('');
          heading = `**${headings[section]} (cd.)**`;
        }
        pages[pages.length - 1] += `${heading}\n${line}`;
        heading = '';
      }
    }

    await interaction.reply({ content: pages[0], flags: MessageFlags.Ephemeral });
    for (const content of pages.slice(1)) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
    }
  }
};
