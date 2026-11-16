// Slash command dla rankingu TOP25 PUBG czlonkow zapisanych w listaklanu.json.
const { AttachmentBuilder, PermissionFlagsBits, SlashCommandBuilder } = require('discord.js');
const { generateTopka, renderTop25Buffer } = require('../src/features/pubgTop');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('topka')
    .setDescription('Ranking PUBG czlonkow klanu')
    .addSubcommand(sub =>
      sub
        .setName('odswiez')
        .setDescription('Odswieza cache danych z PUBG API')
    )
    .addSubcommand(sub =>
      sub
        .setName('top25')
        .setDescription('Wysyla obrazek TOP25')
    ),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    if (sub === 'odswiez' && !interaction.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
      await interaction.reply({ content: 'Ta akcja jest tylko dla moderatorow.', ephemeral: true });
      return;
    }

    if (sub === 'odswiez') {
      await interaction.deferReply({ ephemeral: true });
      const result = await generateTopka({ force: true });

      if (!result.results.length) {
        const details = result.errors.slice(0, 3).map(item => `${item.nick}: ${item.message}`).join('\n');
        await interaction.editReply(
          `Nie udalo sie pobrac danych dla zadnego z ${result.clanMembers} graczy z listy klanu.` +
          (details ? `\n${details}` : '')
        );
        return;
      }

      const skipped = result.errors.length ? ` Nie pobrano: ${result.errors.length}.` : '';
      await interaction.editReply(
        `Topka odswiezona: ${result.results.length}/${result.clanMembers} graczy z listy klanu.${skipped}`
      );
      return;
    }

    if (sub === 'top25') {
      await interaction.deferReply();
      const buffer = await renderTop25Buffer();
      if (!buffer) {
        await interaction.editReply('Brak graczy z ranga Ranked. Uzyj `/topka odswiez`.');
        return;
      }

      const attachment = new AttachmentBuilder(buffer, { name: 'top25.png' });
      await interaction.editReply({ files: [attachment] });
    }
  }
};
