const { PermissionFlagsBits, SlashCommandBuilder } = require('discord.js');
const { config } = require('../src/config');
const {
  refreshMonthlyStats,
  renderMonthlyStatsBuffer,
  runBackgroundCollection,
  isMonthlyStatsCollectionInProgress,
  sendCollectionStatus,
  sendRateLimitStatus
} = require('../src/features/pubgMonthlyStats');

function isManagement(interaction) {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  const allowedRoleIds = new Set([
    config.discord.moderatorRoleId,
    ...config.discord.adminRoleIds
  ].filter(Boolean));
  return interaction.member?.roles?.cache?.some(role => allowedRoleIds.has(role.id)) || false;
}

function currentMonthKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}`;
}

function previousMonthKey() {
  const [year, month] = currentMonthKey().split('-').map(Number);
  const prior = new Date(Date.UTC(year, month - 2, 15));
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit'
  }).formatToParts(prior);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}`;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('topmiesiac')
    .setDescription('Miesięczne TOP 3 statystyk PUBG klanu')
    .addSubcommand(sub => sub.setName('aktualne').setDescription('Pokazuje bieżące TOP 3 miesiąca'))
    .addSubcommand(sub => sub.setName('poprzednie').setDescription('Pokazuje TOP 3 poprzedniego miesiąca'))
    .addSubcommand(sub => sub.setName('odswiez').setDescription('Pobiera nowe mecze i pokazuje bieżące TOP 3')),

  async execute(interaction) {
    if (!isManagement(interaction)) {
      await interaction.reply({
        content: 'Ta komenda jest dostępna tylko dla administracji i moderacji.',
        ephemeral: true
      });
      return;
    }

    const subcommand = interaction.options.getSubcommand();
    if (subcommand === 'odswiez' && isMonthlyStatsCollectionInProgress()) {
      await interaction.reply({
        content: 'Pobieranie miesięcznych statystyk już trwa. Poczekaj na komunikat na kanale statusowym.',
        ephemeral: true
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    let refreshMessage = '';
    if (subcommand === 'odswiez') {
      let result;
      try {
        result = await refreshMonthlyStats();
      } catch (error) {
        await sendRateLimitStatus(interaction.client, error);
        throw error;
      }
      await sendCollectionStatus(interaction.client, result);
      // Ręczne odświeżenie zwraca odpowiedź po jednej paczce, a zaległa
      // kolejka jest dalej opróżniana w tle bez czekania 15 minut.
      runBackgroundCollection(interaction.client)
        .catch(error => sendRateLimitStatus(interaction.client, error).catch(() => undefined));
      refreshMessage =
        `Pobieranie zakończone: **${result.addedMatches}** nowych i **${result.recalculatedMatches}** przeliczonych meczów ` +
        `z **${result.scannedMatches}** sprawdzonych; telemetria: **${result.telemetryMatches || 0}**; ` +
        `w kolejce: **${result.pendingMatches}**; ` +
        `znaleziono **${result.players}** klanowiczów PUBG.` +
        (result.unresolvedPlayers?.length
          ? `\n⚠️ Nie znaleziono w PUBG API: **${result.unresolvedPlayers.join(', ')}**.`
          : '');
    }

    const key = subcommand === 'poprzednie' ? previousMonthKey() : currentMonthKey();
    const imageBuffer = await renderMonthlyStatsBuffer(key);
    await interaction.editReply({
      content: refreshMessage,
      files: [{ attachment: imageBuffer, name: `pubg-top5-${key}.png` }]
    });
  }
};
