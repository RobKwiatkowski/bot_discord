// Lista ekipy ARC Raiders i aktywnosc w jej kategorii glosowej.
// Wspolny transport z Discord Stats; token pozostaje w konfiguracji serwera.
const fs = require('node:fs');
const path = require('node:path');
const { config, env, envBool, envNumber } = require('../config');

const ROLE_ID = '1563297614278033428';
const VOICE_CATEGORY_ID = '1574463479019208755';
const GUILD_VOICE_CHANNEL = 2;
const FORUM_ID = '1506374976532381828';
const FORUM_TAG = 'ArcRiders';
const snowflake = value => /^\d{15,22}$/.test(String(value || ''));
const gameName = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
const validDate = value => Number.isFinite(Date.parse(value || ''));

function memberName(member) {
  const name = member.displayName || member.user?.globalName || member.user?.username || member.id;
  return String(name).split(/\s+[|/]\s+|\s*[•·]\s*/)[0].trim().slice(0, 100) || String(member.id);
}

function participant(member) {
  return {
    id: member.id,
    name: memberName(member),
    avatar: typeof member.displayAvatarURL === 'function' ? member.displayAvatarURL({ extension: 'webp', size: 128 }) : ''
  };
}

function isArcChannel(channel, guildId) {
  return channel?.guild?.id === guildId && channel.type === GUILD_VOICE_CHANNEL && channel.parentId === VOICE_CATEGORY_ID;
}

function createTracker({ roleId = ROLE_ID, initial = {}, now = Date.now, persist = () => {} } = {}) {
  const voiceHistory = initial.version === 2 ? initial : {};
  const state = {
    version: 2,
    trackingSince: validDate(voiceHistory.trackingSince) ? voiceHistory.trackingSince : new Date(now()).toISOString(),
    players: Object.create(null)
  };
  for (const [id, row] of Object.entries(voiceHistory.players || {})) {
    if (snowflake(id) && validDate(row?.lastVoiceAt)) state.players[id] = { lastVoiceAt: row.lastVoiceAt };
  }
  let dirty = !validDate(voiceHistory.trackingSince);

  function eligible(member) {
    return human(member) && member.roles?.cache?.has(roleId);
  }

  function human(member) {
    return Boolean(member?.user && snowflake(member.id) && !member.user.bot);
  }

  function remember(member, stamp) {
    if (!eligible(member) || Date.parse(state.players[member.id]?.lastVoiceAt) >= stamp) return;
    state.players[member.id] = { lastVoiceAt: new Date(stamp).toISOString() };
    dirty = true;
  }

  function save() {
    if (!dirty) return;
    persist(state);
    dirty = false;
  }

  function observeVoice(oldState, newState) {
    if (oldState.channelId === newState.channelId) return false;
    const guildId = newState.guild.id;
    const inCategory = [oldState.channel, newState.channel].some(channel =>
      isArcChannel(channel, guildId) && channel.viewable !== false);
    if (!inCategory) return false;
    remember(newState.member || oldState.member, now());
    save();
    return true;
  }

  function snapshot(guild, { rosterComplete = true } = {}) {
    const stamp = now();
    const channels = [...guild.channels.cache.values()]
      .filter(channel => snowflake(channel.id) && isArcChannel(channel, guild.id) && channel.viewable !== false)
      .sort((a, b) => a.rawPosition - b.rawPosition || a.id.localeCompare(b.id));
    const voiceChannels = new Map(channels.map(channel => [channel.id, {
      id: channel.id,
      name: String(channel.name || 'Kanał głosowy').slice(0, 100),
      members: []
    }]));
    // GUILD_CREATE and VOICE_STATE_UPDATE keep this cache populated independently of the roster fetch.
    for (const voice of guild.voiceStates.cache.values()) {
      const channel = voiceChannels.get(voice.channelId);
      if (!channel || !human(voice.member)) continue;
      channel.members.push(participant(voice.member));
      remember(voice.member, stamp);
    }
    const byName = (a, b) => a.name.localeCompare(b.name, 'pl') || a.id.localeCompare(b.id);
    for (const channel of voiceChannels.values()) channel.members.sort(byName);
    const members = rosterComplete ? [...guild.members.cache.values()].filter(eligible).map(member => ({
      ...participant(member),
      lastVoiceAt: state.players[member.id]?.lastVoiceAt || null
    })).sort(byName) : [];

    save();
    return {
      version: 2,
      roleId,
      guildId: guild.id,
      voiceCategoryId: VOICE_CATEGORY_ID,
      generatedAt: new Date(stamp).toISOString(),
      trackingSince: state.trackingSince,
      rosterComplete,
      members,
      voiceChannels: [...voiceChannels.values()]
    };
  }

  return { observeVoice, snapshot, state };
}

function communityEndpoint(source) {
  if (!source) return '';
  const url = new URL(source);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Niepoprawny adres WordPressa');
  const api = url.pathname.indexOf('/wp-json/');
  url.pathname = (api >= 0 ? url.pathname.slice(0, api) : '') + '/wp-json/legion/v1/arcraiders/community';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function atomicStore(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, file);
}

function snowflakeTime(id) {
  return snowflake(id) ? Number((BigInt(id) >> 22n) + 1420070400000n) : 0;
}

// Only metadata leaves Discord: titles, identifiers and dates, never message bodies.
async function collectForum(guild, now = Date.now) {
  const forum = await guild.channels.fetch(FORUM_ID);
  if (!forum || forum.type !== 15 || forum.guild.id !== guild.id) throw new Error('Nie znaleziono forum ArcRiders');
  const permissions = forum.permissionsFor(guild.members.me);
  if (!permissions?.has(['ViewChannel', 'ReadMessageHistory'])) {
    return {status:'unavailable', threads:[]};
  }
  const tags = forum.availableTags.filter(tag => gameName(tag.name) === gameName(FORUM_TAG)).map(tag => tag.id);
  if (!tags.length) return {status:'tag_missing', threads:[]};
  const all = new Map();
  const add = result => {
    for (const thread of result.threads.values()) {
      if (thread.parentId === FORUM_ID && thread.guild.id === guild.id && thread.appliedTags.some(id => tags.includes(id))) all.set(thread.id, thread);
    }
  };
  add(await forum.threads.fetchActive());
  let before, archiveLimited = false;
  for (let page = 0; page < 20; page++) {
    const result = await forum.threads.fetchArchived({type:'public', limit:100, ...(before ? {before:new Date(before)} : {})});
    add(result);
    if (!result.hasMore) break;
    const oldest = Math.min(...[...result.threads.values()].map(thread => thread.archiveTimestamp).filter(Number.isFinite));
    if (!Number.isFinite(oldest) || (before && oldest >= before) || page === 19) { archiveLimited = true; break; }
    before = oldest;
  }
  const stamp = now();
  const candidates = [...all.values()].filter(thread => snowflake(thread.id) && snowflakeTime(thread.id) <= stamp + 300000)
    .map(thread => ({thread, upper:Math.max(snowflakeTime(thread.id), snowflakeTime(thread.lastMessageId))}))
    .sort((a,b) => b.upper - a.upper);
  const rows = [];
  const activityTime = row => Date.parse(row.lastReplyAt || row.createdAt);
  for (const {thread, upper} of candidates) {
    if (rows.length >= 6 && upper < activityTime(rows[5])) break;
    let reply = null;
    if (thread.lastMessageId !== thread.id) {
      // A pin or other system notification must never become a "new reply".
      const messages = await thread.messages.fetch({limit:100, cache:false});
      reply = [...messages.values()].filter(message => [0,19].includes(message.type) && snowflake(message.id) && BigInt(message.id) > BigInt(thread.id) && snowflakeTime(message.id) <= stamp + 300000)
        .sort((a,b) => snowflakeTime(b.id) - snowflakeTime(a.id))[0] || null;
    }
    rows.push({
      id:thread.id, title:String(thread.name).slice(0,100), createdAt:new Date(snowflakeTime(thread.id)).toISOString(),
      lastReplyAt:reply ? new Date(snowflakeTime(reply.id)).toISOString() : null,
      lastReplyId:reply?.id || null, archived:Boolean(thread.archived)
    });
    rows.sort((a,b) => activityTime(b)-activityTime(a) || (a.id < b.id ? 1 : -1));
    if (rows.length > 6) rows.length = 6;
  }
  return {status:'ok', archiveLimited, threads:rows};
}

function setupForumSync(client, {guildId, endpoint, headers}) {
  const url = new URL(endpoint);
  url.pathname = url.pathname.replace(/\/community\/?$/, '/forum');
  if (url.pathname === new URL(endpoint).pathname) {
    console.warn('[arcRaiders/forum] Endpoint musi konczyc sie /community.');
    return;
  }
  let inFlight = false, rerun = false, debounce;
  async function sync() {
    if (inFlight) { rerun = true; return; }
    if (!client.isReady()) return;
    inFlight = true;
    try {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) throw new Error('Nie znaleziono serwera Discord');
      let data;
      try { data = await collectForum(guild); }
      catch (error) {
        if ([10003,50001,50013].includes(Number(error.code))) data = {status:'unavailable', threads:[]};
        else throw error;
      }
      const payload = {...data, version:1, guildId, forumId:FORUM_ID, tagName:FORUM_TAG, generatedAt:new Date().toISOString()};
      const response = await fetch(url.toString(), {method:'POST', headers, body:JSON.stringify(payload), signal:AbortSignal.timeout(15000)});
      if (!response.ok) throw new Error('WordPress HTTP ' + response.status);
    } catch (error) {
      console.warn('[arcRaiders/forum] Synchronizacja nieudana:', error.code ? 'Discord ' + error.code : error.name === 'TimeoutError' ? 'timeout' : error.message);
    } finally {
      inFlight = false;
      if (rerun) { rerun = false; schedule(); }
    }
  }
  function schedule() {
    clearTimeout(debounce); debounce = setTimeout(sync, 2000); debounce.unref?.();
  }
  const relevant = thread => thread?.guild?.id === guildId && thread?.parentId === FORUM_ID;
  for (const event of ['threadCreate','threadDelete']) client.on(event, thread => { if (relevant(thread)) schedule(); });
  client.on('threadUpdate', (old, thread) => { if (relevant(old) || relevant(thread)) schedule(); });
  for (const event of ['messageCreate','messageDelete']) client.on(event, message => { if (relevant(message.channel)) schedule(); });
  client.on('messageDeleteBulk', (_messages, channel) => { if (relevant(channel)) schedule(); });
  client.on('channelUpdate', (_old, channel) => { if (channel.id === FORUM_ID) schedule(); });
  client.on('shardResume', schedule);
  client.once('clientReady', () => {
    schedule(); const pulse = setInterval(sync, 60000); pulse.unref?.();
    console.log('[arcRaiders/forum] Forum ' + FORUM_ID + ', tag ' + FORUM_TAG + ': synchronizacja wlaczona.');
  });
  return {sync};
}

function setupArcRaiders(client) {
  if (!envBool('ARC_RAIDERS_ENABLED', true)) return;
  if (!config.discord.enableGuildMembersIntent) {
    console.warn('[arcRaiders] Brak Guild Members Intent. Synchronizuje kanaly glosowe bez pelnej listy ekipy.');
  }
  let endpoint;
  try {
    endpoint = env('WP_ARCRAIDERS_ENDPOINT') || communityEndpoint(config.wordpress.discordStatsEndpoint || config.wordpress.clanEndpoint);
    const parsed = new URL(endpoint);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('address');
  } catch {
    console.warn('[arcRaiders] Ustaw poprawny WP_ARCRAIDERS_ENDPOINT.');
    return;
  }
  const token = env('WP_ARCRAIDERS_TOKEN', config.wordpress.discordStatsToken);
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (config.wordpress.user && config.wordpress.appPassword) {
    headers.Authorization = 'Basic ' + Buffer.from(config.wordpress.user + ':' + config.wordpress.appPassword).toString('base64');
  } else {
    console.warn('[arcRaiders] Brak tokenu synchronizacji lub hasla aplikacji WordPress.');
    return;
  }

  const file = path.join(config.paths.dataDir, 'arc_raiders_voice.json');
  let initial = {};
  try { initial = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') console.warn('[arcRaiders] Nie odczytano historii; zachowuje istniejacy plik jako kopie.'); }
  if (Object.keys(initial || {}).length === 0 && fs.existsSync(file)) {
    try { fs.copyFileSync(file, file + '.recovery-' + Date.now()); }
    catch { console.warn('[arcRaiders] Nie moge zabezpieczyc historii; pomijam modul.'); return; }
  }
  const tracker = createTracker({
    initial: initial || {},
    persist: data => atomicStore(file, data)
  });
  let hydrated = false;
  let memberRefresh = null;
  let nextMemberRefresh = 0;
  let inFlight = false;
  let rerun = false;
  let debounce;
  const guildId = config.discord.guildId;
  const forum = setupForumSync(client, {guildId, endpoint, headers});

  function refreshRoster(guild) {
    if (!config.discord.enableGuildMembersIntent || memberRefresh || Date.now() < nextMemberRefresh) return;
    // The channel snapshot still works while the full roster request is pending.
    const refresh = Promise.resolve().then(() => guild.members.fetch({ time: 30000 }));
    memberRefresh = refresh;
    refresh.then(() => {
      if (memberRefresh !== refresh) return;
      memberRefresh = null;
      hydrated = true;
      nextMemberRefresh = Date.now() + 10 * 60 * 1000;
      schedule();
    }, error => {
      if (memberRefresh !== refresh) return;
      memberRefresh = null;
      nextMemberRefresh = Date.now() + 60000;
      console.warn('[arcRaiders] Nie udalo sie odswiezyc listy ekipy:', error.code || error.message);
    });
  }

  function resetRoster() {
    hydrated = false;
    memberRefresh = null;
    nextMemberRefresh = 0;
  }

  async function sync() {
    if (inFlight) { rerun = true; return; }
    if (!client.isReady()) return;
    inFlight = true;
    try {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) throw new Error('Nie znaleziono skonfigurowanego serwera Discord');
      if (guild.available === false) return;
      refreshRoster(guild);
      const payload = tracker.snapshot(guild, { rosterComplete: hydrated });
      const response = await fetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error('WordPress HTTP ' + response.status);
    } catch (error) {
      // Never log request headers, response bodies, passwords, or bearer tokens.
      console.warn('[arcRaiders] Synchronizacja nieudana:', error.name === 'TimeoutError' ? 'timeout' : error.message);
    } finally {
      inFlight = false;
      if (rerun) { rerun = false; schedule(); }
    }
  }
  function schedule() {
    clearTimeout(debounce);
    debounce = setTimeout(sync, 1500);
    debounce.unref?.();
  }
  for (const event of ['guildMemberAdd', 'guildMemberRemove']) {
    client.on(event, member => { if (member.guild?.id === guildId) schedule(); });
  }
  client.on('guildMemberUpdate', (_old, member) => { if (member.guild?.id === guildId) schedule(); });
  client.on('voiceStateUpdate', (oldState, state) => {
    if (state.guild?.id !== guildId) return;
    try {
      if (tracker.observeVoice(oldState, state)) schedule();
    } catch (error) {
      console.warn('[arcRaiders] Nie zapisano aktywnosci glosowej:', error.code || error.message);
      schedule();
    }
  });
  for (const event of ['channelCreate', 'channelDelete']) {
    client.on(event, channel => { if (isArcChannel(channel, guildId)) schedule(); });
  }
  client.on('channelUpdate', (oldChannel, channel) => {
    if (isArcChannel(oldChannel, guildId) || isArcChannel(channel, guildId) || channel.id === VOICE_CATEGORY_ID && channel.guild?.id === guildId) schedule();
  });
  client.on('guildAvailable', guild => {
    if (guild.id !== guildId) return;
    resetRoster();
    schedule();
  });
  client.on('shardResume', schedule);
  client.on('shardDisconnect', resetRoster);
  client.once('clientReady', () => {
    schedule();
    const pulse = setInterval(sync, Math.max(15000, Math.min(30000, envNumber('ARC_RAIDERS_SYNC_MS', 20000))));
    pulse.unref?.();
    console.log('[arcRaiders] Kategoria ' + VOICE_CATEGORY_ID + ': synchronizacja glosowa wlaczona.');
  });
  return { sync, tracker, forum };
}

module.exports = { setupArcRaiders, createTracker, memberName, communityEndpoint, collectForum, setupForumSync, snowflakeTime };
