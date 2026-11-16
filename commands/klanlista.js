// Wyświetla aktualną lokalną listę członków klanu Legion.
const { AttachmentBuilder, SlashCommandBuilder } = require('discord.js');
const { createClanCard } = require('../klan/clanCard');
const { createClanEmbed } = require('../klan/clanEmbed');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('klanlista')
    .setDescription('Wyświetla listę członków klanu Legion'),

  async execute(interaction) {
    await interaction.deferReply();

    try {
      const buffer = await createClanCard({ guild: interaction.guild });
      const attachment = new AttachmentBuilder(buffer, { name: 'klan-legion.png' });
      await interaction.editReply({ files: [attachment] });
    } catch (err) {
      console.error('Błąd /klanlista:', err);
      const embed = createClanEmbed();
      await interaction.editReply({ embeds: [embed] });
    }
  }
};
