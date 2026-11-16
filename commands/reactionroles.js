const fs = require('fs');
const path = require('path');
const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits: P } = require('discord.js');
const { config } = require('../src/config');
const settings = require('../src/reactionRolesConfig');
const { writeJson } = require('../src/jsonStore');
const { removeTrackedRole } = require('../src/persistentRoleStore');
const stateFile = path.join(config.paths.dataDir, 'reaction_roles.json');
let reactionMessageId = settings.messageId;
if (fs.existsSync(stateFile)) {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!/^\d{17,20}$/.test(saved.messageId)) throw new Error('Niepoprawny reaction_roles.json');
    reactionMessageId = saved.messageId;
}
let busy = false;
const emojiId = emoji => emoji.match(/^<a?:[^:]+:(\d+)>$/)?.[1] || emoji.replace(/\uFE0F/g, '');
const matches = (reaction, entry) => (reaction.emoji.id || emojiId(reaction.emoji.name)) === emojiId(entry.emoji);
// Unicode wysylamy bez zmian; normalizacja sluzy tylko do porownywania.
const reactionInput = emoji => emoji.startsWith('<') ? emojiId(emoji) : emoji;
async function ensureReactions(message) {
    for (const entry of settings.entries) {
        const existing = [...message.reactions.cache.values()].filter(r => matches(r, entry));
        if (!existing.length) {
            await message.react(reactionInput(entry.emoji));
            continue;
        }
        if (existing.length < 2) continue;
        // Usuwamy tylko duplikaty zawierajace wylacznie reakcje tego bota.
        // Nawet pojedyncza reakcja gracza oznacza zachowanie calej ikony.
        const botOnly = [];
        const withUsers = [];
        for (const reaction of existing) {
            const users = await reaction.users.fetch({ limit: 100 });
            if (users.size === 1 && users.has(message.client.user.id) && reaction.count === 1) {
                botOnly.push(reaction);
            } else {
                withUsers.push(reaction);
            }
        }
        const keep = withUsers[0] || botOnly.find(r => r.emoji.name === entry.emoji) || botOnly[0];
        for (const reaction of botOnly) {
            if (reaction !== keep) await reaction.remove();
        }
    }
}
function buildEmbed() {
    return new EmbedBuilder().setTitle('🎮 Wybierz gry, które Cię interesują')
        .setDescription('Kliknij ikonę reakcji, aby otrzymać rolę:\n\n' + settings.entries
            .map(e => `${e.separator ? '\n' : ''}${e.emoji} — ${e.name}`).join('\n')).setColor('Blue');
}
async function validate(guild) {
    const all = [...settings.entries, ...settings.retired.filter(e => e.roleId !== undefined)];
    const missing = all.filter(e => !/^\d{17,20}$/.test(e.roleId || ''));
    if (missing.length) throw new Error(`Uzupelnij ID rol w src/reactionRolesConfig.js: ${missing.map(e => e.name).join(', ')}`);
    if (new Set(all.map(e => e.roleId)).size !== all.length) throw new Error('ID rol musza byc rozne');
    const me = await guild.members.fetchMe();
    if (!me.permissions.has(P.ManageRoles)) throw new Error('Bot potrzebuje Zarzadzania rolami');
    for (const e of all) {
        const role = await guild.roles.fetch(e.roleId);
        if (!role || role.id === guild.id || role.managed || !role.editable) throw new Error(`Bot nie moze zarzadzac rola ${e.name}. Sprawdz ID i hierarchie rol`);
    }
    const emojis = await guild.emojis.fetch();
    for (const e of settings.entries) {
        if (e.emoji.startsWith('<') && !emojis.has(emojiId(e.emoji))) throw new Error(`Emoji ${e.name} nie istnieje na tym serwerze. Sprawdz ID emoji`);
    }
    return me;
}
async function eachUser(reaction, callback) {
    let after;
    while (true) {
        const users = await reaction.users.fetch({ limit: 100, ...(after ? { after } : {}) });
        for (const user of users.values()) if (!user.bot) await callback(user);
        if (users.size < 100) break;
        after = users.last().id;
    }
}
module.exports = {
    data: new SlashCommandBuilder().setName('reactionroles').setDescription('Zarzadzanie rolami z reakcji')
        .setDefaultMemberPermissions(P.Administrator)
        .addSubcommand(s => s.setName('update').setDescription('Edytuje obecny post, zachowujac reakcje aktywnych gier'))
        .addSubcommand(s => s.setName('create').setDescription('Tworzy post tylko gdy dotychczasowy zostal usuniety'))
        .addSubcommand(s => s.setName('sync').setDescription('Nadaje brakujace role na podstawie reakcji')),
    async execute(interaction) {
        if (!interaction.guild || interaction.guildId !== config.discord.guildId || !interaction.memberPermissions?.has(P.Administrator)) {
            return interaction.reply({ content: 'Komenda tylko dla administratora skonfigurowanego serwera.', ephemeral: true });
        }
        await interaction.deferReply({ ephemeral: true });
        if (busy) return interaction.editReply('Trwa juz aktualizacja. Sprobuj ponownie po jej zakonczeniu.');
        busy = true;
        try {
            const sub = interaction.options.getSubcommand();
            const channel = await interaction.guild.channels.fetch(config.reactionRoles.channelId);
            if (!channel?.messages) throw new Error('Nie znaleziono kanalu reaction roles');
            if (sub === 'create') {
                try {
                    await channel.messages.fetch(reactionMessageId);
                    throw new Error('Post juz istnieje. Uzyj /reactionroles update, aby zachowac reakcje');
                } catch (e) { if (e.code !== 10008) throw e; }
                await validate(interaction.guild);
                const message = await channel.send({ embeds: [buildEmbed()] });
                reactionMessageId = message.id;
                writeJson(stateFile, { messageId: message.id });
                await ensureReactions(message);
                return await interaction.editReply(`Utworzono post: ${message.url}. ID zapisano na kolejne restarty.`);
            }
            const message = await channel.messages.fetch(reactionMessageId);
            if (sub === 'update') {
                const me = await validate(interaction.guild);
                if (message.author.id !== interaction.client.user.id) throw new Error('Bot moze edytowac tylko swoja wiadomosc');
                if (!channel.permissionsFor(me)?.has([P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.EmbedLinks, P.AddReactions, P.ManageMessages])) {
                    throw new Error('Bot potrzebuje odczytu historii, wysylania wiadomosci i embedow, dodawania reakcji oraz Zarzadzania wiadomosciami');
                }
                // Pobieramy wszystkich przed edycja. Pozostalych rol ani reakcji nie usuwamy.
                const members = settings.retired.some(e => e.roleId)
                    ? await interaction.guild.members.fetch() : new Map();
                await message.edit({ embeds: [buildEmbed()] });
                await ensureReactions(message);
                let removed = 0;
                for (const e of settings.retired) {
                    if (e.roleId) removeTrackedRole(interaction.guildId, e.roleId);
                    for (const member of members.values()) {
                        if (member.roles.cache.has(e.roleId)) {
                            await member.roles.remove(e.roleId, 'Wycofanie gry z reaction roles');
                            removed++;
                        }
                    }
                    for (const reaction of message.reactions.cache.values()) {
                        if (reaction.emoji.name === e.emojiName) await reaction.remove();
                    }
                }
                return await interaction.editReply(`Zaktualizowano post: ${message.url}. Zachowano reakcje i role pozostalych gier. Odebrano rol wycofanych gier: ${removed}.`);
            }
            let added = 0;
            for (const e of settings.entries) {
                if (!e.roleId) continue;
                const reaction = message.reactions.cache.find(r => matches(r, e));
                if (!reaction) continue;
                await eachUser(reaction, async user => {
                    const member = await interaction.guild.members.fetch(user.id).catch(error => {
                        if (error.code === 10007) return null;
                        throw error;
                    });
                    if (member && !member.roles.cache.has(e.roleId)) { await member.roles.add(e.roleId); added++; }
                });
            }
            await interaction.editReply(`Synchronizacja zakonczona. Nadano brakujacych rol: ${added}.`);
        } catch (error) {
            console.error('[reactionroles]', error);
            await interaction.editReply(`Nie zakonczono operacji: ${error.message}. Jesli zmiany juz sie rozpoczely, popraw problem i ponow komende.`);
        } finally { busy = false; }
    },
    registerReactionHandler(client) {
        for (const [event, operation] of [['messageReactionAdd', 'add'], ['messageReactionRemove', 'remove']]) {
            client.on(event, async (reaction, user) => {
                if (user.bot || reaction.message.id !== reactionMessageId || reaction.message.channelId !== config.reactionRoles.channelId || reaction.message.guildId !== config.discord.guildId) return;
                try {
                    if (reaction.partial) await reaction.fetch();
                    if (reaction.message.partial) await reaction.message.fetch();
                    const entry = settings.entries.find(e => matches(reaction, e));
                    if (!entry?.roleId) return;
                    const member = await reaction.message.guild.members.fetch(user.id);
                    await member.roles[operation](entry.roleId);
                } catch (error) { console.error(`[reactionroles] ${operation}:`, error); }
            });
        }
    }
};
