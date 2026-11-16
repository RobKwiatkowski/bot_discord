// Losowo dzieli osoby z kanalu glosowego na zespoly i publikuje wynik.
const { SlashCommandBuilder, ChannelType } = require("discord.js");

module.exports = {
  data: new SlashCommandBuilder()
    .setName("losuj")
    .setDescription("Losowo dzieli graczy z kanału głosowego na teamy")
    .addChannelOption(option =>
      option
        .setName("kanal")
        .setDescription("Kanał głosowy z graczami")
        .addChannelTypes(ChannelType.GuildVoice)
        .setRequired(true)
    )
    .addIntegerOption(option =>
      option
        .setName("ilosc")
        .setDescription("Liczba osób w teamie (2–10)")
        .setMinValue(2)
        .setMaxValue(10)
        .setRequired(true)
    ),

  async execute(interaction) {
    try {
      // ⏳ Rezerwujemy interakcję
      await interaction.deferReply({ ephemeral: true });

      const voiceChannel = interaction.options.getChannel("kanal");
      const teamSize = interaction.options.getInteger("ilosc");

      // Walidacja kanału
      if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) {
        return interaction.editReply(
          "❌ Wybrany kanał nie jest kanałem głosowym."
        );
      }

      // Pobranie użytkowników (bez botów)
      const members = [...voiceChannel.members.values()]
        .filter(member => !member.user.bot);

      if (members.length < teamSize) {
        return interaction.editReply(
          "❌ Za mało osób na kanale do losowania."
        );
      }

      // 🔀 Tasowanie (Fisher–Yates)
      for (let i = members.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [members[i], members[j]] = [members[j], members[i]];
      }

      // 👥 Podział na teamy
      const teams = [];
      for (let i = 0; i < members.length; i += teamSize) {
        teams.push(members.slice(i, i + teamSize));
      }

      // 📝 Budowa wiadomości (bez pingów)
      let message = `🎲 LOSOWANIE (teamy ${teamSize}-osobowe)\n\n`;

      teams.forEach((team, index) => {
        message += `**Team ${index + 1}**:\n`;
        team.forEach(member => {
          message += `- ${member.displayName}\n`;
        });
        message += "\n";
      });

      // Bez ustawienia ENV publikujemy w miejscu wywolania komendy.
      const targetChannelId = process.env.LOSUJ_CHANNEL_ID?.trim() || interaction.channelId;
      // Discord ogranicza pojedyncza wiadomosc do 2000 znakow.
      const chunks = message.match(/[\s\S]{1,1900}/g) || [];
      let sentCount = 0;
      try {
        const targetChannel = await interaction.guild.channels.fetch(targetChannelId);
        if (!targetChannel || !targetChannel.isTextBased() || typeof targetChannel.send !== "function") {
          const error = new Error("Nie znaleziono kanału do publikacji wyników.");
          error.code = 10003;
          throw error;
        }
        for (const content of chunks) {
          await targetChannel.send({ content, allowedMentions: { parse: [] } });
          sentCount++;
        }
      } catch (error) {
        console.error("Błąd publikacji /losuj:", { channelId: targetChannelId, code: error.code, message: error.message });
        const reason = error.code === 10003
          ? `Nie znaleziono kanału publikacji (ID: ${targetChannelId}).`
          : [50001, 50013].includes(error.code)
            ? `Bot nie ma dostępu lub uprawnienia do wysyłania wiadomości na kanale (ID: ${targetChannelId}).`
            : "Nie udało się opublikować wyników na kanale.";
        await interaction.editReply({
          content: `⚠️ ${reason} Wynik losowania otrzymasz poniżej prywatnie.`,
          allowedMentions: { parse: [] }
        });
        for (const content of chunks.slice(sentCount)) {
          await interaction.followUp({ content, ephemeral: true, allowedMentions: { parse: [] } });
        }
        return;
      }

      // ✅ Finalna odpowiedź
      await interaction.editReply(
        "✅ Teamy zostały wylosowane."
      );

    } catch (err) {
      console.error("❌ Błąd /losuj:", err);

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(
          "❌ Wystąpił błąd podczas losowania."
        );
      }
    }
  }
};
