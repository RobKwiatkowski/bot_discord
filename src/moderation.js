const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { PermissionFlagsBits: P, SlashCommandBuilder } = require('discord.js');
const { config } = require('./config');

const file = path.join(config.paths.dataDir, 'moderation_penalties.json');
let records;
let busy = false;
const locks = new Set();
function state() {
  if (!records) {
    records = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  }
  return records;
}
function save() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state(), null, 2));
  fs.renameSync(`${file}.tmp`, file);
}
function isAdmin(member) {
  return member.permissions.has(P.Administrator) || member.roles.cache.some(r => config.discord.adminRoleIds.includes(r.id));
}
function duration(name, value) {
  if (!Number.isInteger(value)) throw new Error('Podaj pełną liczbę jednostek czasu.');
  if (name === 'wycisz' && value >= 5 && value <= 60) return value * 60000;
  if (name === 'przerwa' && [1, 2, 3, 4, 5, 6, 24, 72, 96, 120, 144, 168].includes(value)) return value * 3600000;
  if (name === 'banczasowy' && value >= 7 && value <= 30) return value * 86400000;
  throw new Error('Czas jest poza dozwolonym zakresem.');
}

function makeCommand(name, description) {
  const adminOnly = ['banuj', 'banczasowy', 'wykop'].includes(name);
  const data = new SlashCommandBuilder().setName(name).setDescription(description).setDMPermission(false)
    .addUserOption(o => o.setName('uzytkownik').setDescription('Osoba, której dotyczy kara').setRequired(true));
  // Kontrola ról odbywa się również podczas wykonania. Domyślna widoczność
  // Administrator wymaga nadpisania w Integracjach dla własnych ról serwera.
  data.setDefaultMemberPermissions(adminOnly ? P.Administrator : P.ModerateMembers);
  if (name === 'wycisz') data.addIntegerOption(o => o.setName('minuty').setDescription('Od 5 do 60 minut').setMinValue(5).setMaxValue(60).setRequired(true));
  if (name === 'banczasowy') data.addIntegerOption(o => o.setName('dni').setDescription('Od 7 do 30 dni').setMinValue(7).setMaxValue(30).setRequired(true));
  if (name === 'przerwa') data.addIntegerOption(o => o.setName('czas').setDescription('Czas przerwy').setRequired(true).addChoices(
    ...[1, 2, 3, 4, 5, 6, 24, 72, 96, 120, 144, 168].map(h => ({ name: h < 24 ? `${h} godz.` : `${h / 24} dni`, value: h }))));
  data.addStringOption(o => o.setName('powod').setDescription('Powód nałożenia kary').setMaxLength(300).setRequired(true));
  return { data, async execute(i) {
    if (!i.inGuild()) return i.reply({ content: 'Użyj komendy na serwerze.', ephemeral: true });
    await i.deferReply({ ephemeral: true });
    let key;
    let locked = false;
    try {
      const actor = await i.guild.members.fetch(i.user.id);
      if (!isAdmin(actor) && (adminOnly || !actor.roles.cache.has(config.discord.moderatorRoleId))) throw new Error('Brak uprawnień do tej komendy.');
      const user = i.options.getUser('uzytkownik', true);
      key = `${i.guildId}:${user.id}`;
      if (locks.has(key)) throw new Error('Inna operacja wobec tej osoby jest w toku. Spróbuj ponownie.');
      locks.add(key); locked = true;
      const target = await i.guild.members.fetch(user.id);
      const bot = await i.guild.members.fetchMe();
      if ([i.user.id, bot.id, i.guild.ownerId].includes(user.id)) throw new Error('Nie możesz ukarać siebie, bota ani właściciela serwera.');
      if (actor.id !== i.guild.ownerId && actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) throw new Error('Użytkownik ma równą lub wyższą rolę od Twojej.');
      if (bot.roles.highest.comparePositionTo(target.roles.highest) <= 0) throw new Error('Rola bota musi być wyżej niż rola użytkownika.');
      const reason = i.options.getString('powod', true).trim();
      if (!reason) throw new Error('Podaj powód kary.');
      const ms = adminOnly && name !== 'banczasowy' ? null : duration(name, i.options.getInteger(name === 'wycisz' ? 'minuty' : name === 'banczasowy' ? 'dni' : 'czas', true));
      const audit = `${name} | moderator ${i.user.id} | ${reason}`;
      const timedKey = `${key}:${name === 'wycisz' ? 'mute' : 'ban'}`;
      if (name === 'przerwa') {
        if (!target.moderatable) throw new Error('Bot nie może nałożyć przerwy tej osobie. Sprawdź uprawnienia i role.');
        if (target.communicationDisabledUntilTimestamp > Date.now() + ms) throw new Error('Ta osoba ma już dłuższą przerwę.');
        await target.timeout(ms, audit);
      } else if (name === 'wycisz' || name === 'banczasowy') {
        if (name === 'wycisz' && (!target.voice.channelId || target.voice.serverMute)) throw new Error('Osoba musi być na kanale głosowym i nie może być już wyciszona.');
        if (name === 'wycisz' && !bot.permissions.has(P.MuteMembers)) throw new Error('Bot nie ma uprawnienia do wyciszania członków.');
        if (name === 'banczasowy' && !target.bannable) throw new Error('Bot nie może zbanować tej osoby.');
        if (state()[timedKey]) throw new Error('Ta osoba ma już zapisaną karę tego typu.');
        const token = randomUUID();
        const entry = { guildId: i.guildId, userId: user.id, kind: name === 'wycisz' ? 'mute' : 'ban', until: Date.now() + ms, reason: `${audit} | ${token}` };
        state()[timedKey] = entry;
        save(); // Trwały zapis przed wysłaniem żądania do Discorda.
        try {
          if (name === 'wycisz') await target.voice.setMute(true, entry.reason);
          else await target.ban({ reason: entry.reason });
        } catch (error) {
          // Przy błędzie sieci wynik może być nieznany. Zachowaj termin odwołania.
          if (error.status >= 400 && error.status < 500) { delete state()[timedKey]; save(); }
          throw error;
        }
      } else if (name === 'banuj') {
        if (!target.bannable) throw new Error('Bot nie może zbanować tej osoby.');
        await target.ban({ reason: audit });
        delete state()[`${key}:ban`]; save();
      } else {
        if (!target.kickable) throw new Error('Bot nie może wyrzucić tej osoby.');
        await target.kick(audit);
      }
      await i.editReply({ content: `Wykonano /${name} wobec <@${user.id}>.${ms ? ` Koniec kary: <t:${Math.floor((Date.now() + ms) / 1000)}:F>.` : ''} Powód: ${reason}`, allowedMentions: { parse: [] } });
    } catch (error) {
      console.error(`[moderation] /${name}`, error);
      await i.editReply({ content: `Nie udało się wykonać kary: ${error.message}`, allowedMentions: { parse: [] } });
    } finally { if (locked) locks.delete(key); }
  } };
}

async function expire(client) {
  if (busy) return;
  busy = true;
  try {
    for (const [key, entry] of Object.entries(state())) {
      if (entry.until > Date.now()) continue;
      const lock = `${entry.guildId}:${entry.userId}`;
      if (locks.has(lock)) continue;
      locks.add(lock);
      try {
        const guild = await client.guilds.fetch(entry.guildId);
        if (entry.kind === 'ban') {
          const ban = await guild.bans.fetch(entry.userId).catch(e => { if (e.code === 10026) return null; throw e; });
          // Nie zdejmuj późniejszego bana nałożonego ręcznie lub przez inny system.
          if (ban && ban.reason === entry.reason) await guild.members.unban(entry.userId, 'Koniec bana czasowego');
        } else {
          const member = await guild.members.fetch(entry.userId).catch(e => { if (e.code === 10007) return null; throw e; });
          if (member?.voice.serverMute) {
            if (!member.voice.channelId) continue; // Zdejmij po ponownym wejściu na głosowy.
            await member.voice.setMute(false, 'Koniec czasowego wyciszenia');
          }
        }
        delete state()[key]; save();
      } catch (error) { console.error('[moderation] Nie udało się zakończyć kary, ponowię próbę:', error); }
      finally { locks.delete(lock); }
    }
  } finally { busy = false; }
}
function setupModeration(client) {
  client.once('clientReady', () => {
    expire(client).catch(console.error);
    const timer = setInterval(() => expire(client).catch(console.error), 15000);
    timer.unref();
  });
  client.on('voiceStateUpdate', (oldState, newState) => {
    if (newState.channelId && oldState.channelId !== newState.channelId) expire(client).catch(console.error);
  });
}
module.exports = { makeCommand, setupModeration, duration, expire };
