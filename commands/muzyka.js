const {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder
} = require('discord.js');
const {
  addInputFromInteraction,
  assertMusicVoiceAllowed,
  controlPlayback,
  getGuildPlayer,
  getSettings,
  publishPanel,
  showQueue,
  updateMusicSettings,
  updatePanel
} = require('../src/features/music');

const EPHEMERAL_FLAGS = 64;

function canManageMusic(interaction) {
  return interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
}

function formatSettings(settings) {
  return [
    `kanał wspólnego panelu: ${settings.textChannelId ? `<#${settings.textChannelId}>` : 'nie ustawiono'}`,
    'komendy muzyki działają również w czacie Twojego kanału głosowego',
    `kanal glosowy: ${settings.voiceChannelId ? `<#${settings.voiceChannelId}>` : 'wedlug uzytkownika'}`,
    `maks. kolejka: ${settings.maxQueueSize}`,
    `wyniki wyszukiwania: ${settings.searchLimit}`,
    `auto-rozlaczenie: ${Math.round(settings.idleDisconnectMs / 1000)} s`
  ].join('\n');
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('muzyka')
    .setDescription('Odtwarzanie muzyki na kanale glosowym')
    .addSubcommand(sub =>
      sub
        .setName('graj')
        .setDescription('Dodaje utwór, playlistę lub pokazuje dopasowania dla linku Spotify')
        .addStringOption(option =>
          option
            .setName('utwor')
            .setDescription('Nazwa utworu, link YouTube albo link Spotify')
            .setRequired(true)
        )
    )
    .addSubcommand(sub =>
      sub
        .setName('szukaj')
        .setDescription('Wyszukuje utwór do wyboru lub obsługuje podany link')
        .addStringOption(option =>
          option
            .setName('utwor')
            .setDescription('Nazwa utworu, link YouTube albo link Spotify')
            .setRequired(true)
        )
    )
    .addSubcommand(sub =>
      sub
        .setName('panel')
        .setDescription('Publikuje panel muzyki, domyślnie w czacie Twojego kanału głosowego')
        .addChannelOption(option =>
          option
            .setName('kanal')
            .setDescription('Kanał na panel, również czat kanału głosowego')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice)
            .setRequired(false)
        )
    )
    .addSubcommand(sub =>
      sub
        .setName('kolejka')
        .setDescription('Pokazuje aktualna kolejke')
    )
    .addSubcommand(sub =>
      sub
        .setName('pauza')
        .setDescription('Wstrzymuje odtwarzanie')
    )
    .addSubcommand(sub =>
      sub
        .setName('wznow')
        .setDescription('Wznawia odtwarzanie')
    )
    .addSubcommand(sub =>
      sub
        .setName('next')
        .setDescription('Pomija aktualny utwor')
    )
    .addSubcommand(sub =>
      sub
        .setName('stop')
        .setDescription('Zatrzymuje muzyke i czysci kolejke')
    )
    .addSubcommand(sub =>
      sub
        .setName('status')
        .setDescription('Pokazuje status i ustawienia muzyki')
    )
    .addSubcommand(sub =>
      sub
        .setName('ustaw')
        .setDescription('Ustawia kanal glosowy, kanal panelu i limity')
        .addStringOption(option =>
          option
            .setName('tryb_glosowy')
            .setDescription('Wybierz głosowy użytkownika lub jeden stały kanał')
            .addChoices(
              { name: 'Kanał użytkownika', value: 'member' },
              { name: 'Stały kanał', value: 'fixed' }
            )
        )
        .addChannelOption(option =>
          option
            .setName('kanal_glosowy')
            .setDescription('Staly kanal glosowy dla muzyki')
            .addChannelTypes(ChannelType.GuildVoice)
            .setRequired(false)
        )
        .addChannelOption(option =>
          option
            .setName('kanal_panelu')
            .setDescription('Kanał wspólnego panelu (komendy działają też w czacie własnego głosowego)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice)
            .setRequired(false)
        )
        .addIntegerOption(option =>
          option
            .setName('maks_kolejka')
            .setDescription('Maksymalna liczba utworow w kolejce')
            .setMinValue(1)
            .setMaxValue(200)
            .setRequired(false)
        )
        .addIntegerOption(option =>
          option
            .setName('wyniki')
            .setDescription('Liczba wynikow wyszukiwania w panelu')
            .setMinValue(1)
            .setMaxValue(10)
            .setRequired(false)
        )
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: EPHEMERAL_FLAGS });

    try {
      const sub = interaction.options.getSubcommand();

      if (sub === 'graj' || sub === 'szukaj') {
        const input = interaction.options.getString('utwor');
        await addInputFromInteraction(interaction, input, { choose: sub === 'szukaj' });
        return;
      }

      if (sub === 'panel') {
        if (!canManageMusic(interaction)) {
          await interaction.editReply('Tylko osoby z Manage Server moga publikowac panel muzyki.');
          return;
        }

        const channel = interaction.options.getChannel('kanal') ||
          interaction.member?.voice?.channel || interaction.channel;
        assertMusicVoiceAllowed(channel);
        const message = await publishPanel(interaction, channel);
        await interaction.editReply(`Panel muzyki opublikowany: ${message.url}`);
        return;
      }

      if (sub === 'kolejka') {
        await showQueue(interaction);
        return;
      }

      if (['pauza', 'wznow', 'next', 'stop'].includes(sub)) {
        await controlPlayback(interaction, sub);
        return;
      }

      if (sub === 'status') {
        const settings = getSettings();
        const player = getGuildPlayer(interaction.client, interaction.guildId);
        const current = player.current
          ? `teraz gra: ${player.current.title}`
          : 'teraz gra: nic';
        const activeChannel = player.voiceChannelId ? `\nAktywna sesja: <#${player.voiceChannelId}>` : '';
        await interaction.editReply(`${current}${activeChannel}\n${formatSettings(settings)}`);
        return;
      }

      if (sub === 'ustaw') {
        if (!canManageMusic(interaction)) {
          await interaction.editReply('Tylko osoby z Manage Server moga zmieniac ustawienia muzyki.');
          return;
        }

        const voiceMode = interaction.options.getString('tryb_glosowy');
        const voiceChannel = interaction.options.getChannel('kanal_glosowy');
        const textChannel = interaction.options.getChannel('kanal_panelu');
        const maxQueueSize = interaction.options.getInteger('maks_kolejka');
        const searchLimit = interaction.options.getInteger('wyniki');

        const updates = {};
        if (voiceMode === 'member' && voiceChannel) {
          throw new Error('Wybierz tryb kanału użytkownika albo podaj stały kanał.');
        }
        if (voiceMode === 'fixed' && !voiceChannel && !getSettings().voiceChannelId) {
          throw new Error('Podaj kanał głosowy dla trybu stałego.');
        }
        if (voiceChannel) {
          assertMusicVoiceAllowed(voiceChannel);
          updates.voiceChannelId = voiceChannel.id;
          updates.voiceMode = 'fixed';
        }
        if (voiceMode) updates.voiceMode = voiceMode;
        if (textChannel) updates.textChannelId = textChannel.id;
        if (maxQueueSize !== null) updates.maxQueueSize = maxQueueSize;
        if (searchLimit !== null) updates.searchLimit = searchLimit;

        if (Object.keys(updates).length === 0) {
          await interaction.editReply('Podaj przynajmniej jedno ustawienie.');
          return;
        }

        const settings = updateMusicSettings(updates);
        void updatePanel(interaction.client, interaction.guildId);
        await interaction.editReply(`Zapisano ustawienia muzyki:\n${formatSettings(settings)}`);
      }
    } catch (error) {
      console.error(`[music] Blad komendy /muzyka ${interaction.options.getSubcommand(false) || ''}:`, error);
      await interaction.editReply(error.message || 'Nie udalo sie wykonac komendy muzyki.');
    }
  }
};
