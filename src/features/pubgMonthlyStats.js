// Archiwum indywidualnych wynikow PUBG dla czlonkow klanu. Jeden mecz jest
// pobierany tylko raz, nawet gdy gralo w nim kilku sledzonych graczy.
const cron = require('node-cron');
const path = require('path');
const { createCanvas, loadImage } = require('canvas');
const { config } = require('../config');
const { readJson, writeJson } = require('../jsonStore');
const { getMembers } = require('../../klan/clanStore');

const fetch = (...args) => import('node-fetch').then(({ default: fetchImpl }) => fetchImpl(...args));
let requestQueue = Promise.resolve();
let refreshPromise = null;
let backgroundCollectionPromise = null;
let lastRateLimitNotificationAt = 0;
const RATE_LIMIT_NOTIFICATION_COOLDOWN_MS = 15 * 60 * 1000;

function isMonthlyStatsCollectionInProgress() {
  return Boolean(refreshPromise || backgroundCollectionPromise);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

function getClanPlayers() {
  const seen = new Set();
  return getMembers().reduce((players, member) => {
    const nick = String(member?.pubgNick || member?.pubgName || member?.username || '').trim();
    const key = normalized(nick);
    if (!nick || seen.has(key)) return players;
    seen.add(key);
    players.push({ nick, displayName: String(member?.username || nick).trim() });
    return players;
  }, []);
}

function requestIntervalMs() {
  const rpm = Math.max(1, Number(config.pubg.monthlyStatsRequestsPerMinute) || 10);
  return Math.ceil(60000 / rpm) + 250;
}

function monthlyRequest(url) {
  const run = requestQueue.catch(() => undefined).then(async () => {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${config.pubg.monthlyStatsApiKey}`,
        Accept: 'application/vnd.api+json',
        'User-Agent': 'Sentinel Discord Bot monthly statistics'
      }
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      const error = new Error(`PUBG API ${response.status}: ${response.statusText}`);
      error.status = response.status;
      error.retryAfter = response.headers.get('retry-after');
      error.operation = url.includes('/players?')
        ? 'pobieranie listy graczy'
        : url.includes('/matches/')
          ? 'pobieranie danych meczu'
          : 'pobieranie danych PUBG';
      throw error;
    }
    return response.json();
  });
  // Osobna kolejka zachowuje limit nowego klucza i nie blokuje reszty bota.
  requestQueue = run.catch(() => undefined).then(() => delay(requestIntervalMs()));
  return run;
}

function chunk(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

function defaultState() {
  return {
    version: 2,
    collectionStartedAt: null,
    matches: {},
    pendingMatchIds: {},
    trackedPlayersById: {},
    winnerCalculationVersion: 3,
    telemetryCalculationVersion: 1,
    publishedMonths: {}
  };
}

function loadState() {
  const state = readJson(config.files.monthlyPubgStats, defaultState());
  state.version = 2;
  state.collectionStartedAt = state.collectionStartedAt || null;
  state.matches = state.matches && typeof state.matches === 'object' ? state.matches : {};
  state.pendingMatchIds = state.pendingMatchIds && typeof state.pendingMatchIds === 'object'
    ? state.pendingMatchIds : {};
  state.trackedPlayersById = state.trackedPlayersById && typeof state.trackedPlayersById === 'object'
    ? state.trackedPlayersById : {};
  // Brak tej wersji oznacza archiwum utworzone przed poprawką liczenia
  // zwycięstw według miejsca drużyny.
  state.winnerCalculationVersion = Number(state.winnerCalculationVersion || 0);
  state.telemetryCalculationVersion = Number(state.telemetryCalculationVersion || 0);
  state.publishedMonths = state.publishedMonths && typeof state.publishedMonths === 'object'
    ? state.publishedMonths : {};
  return state;
}

function pendingMatchCount(state) {
  return Object.keys(state.pendingMatchIds).length;
}

function enqueueMatch(state, matchId) {
  if (!matchId || state.matches[matchId]) return false;
  if (!state.pendingMatchIds[matchId]) {
    state.pendingMatchIds[matchId] = { discoveredAt: new Date().toISOString(), attempts: 0 };
    return true;
  }
  return false;
}

function trackedPlayersMap(state) {
  return new Map(Object.entries(state.trackedPlayersById).map(([playerId, player]) => [
    playerId,
    { ...player, playerId }
  ]));
}

function trackedPlayersByNameMap(trackedById) {
  const byName = new Map();
  for (const player of trackedById.values()) {
    for (const name of [player.nick, player.displayName]) {
      const key = normalized(name);
      if (key) byName.set(key, player);
    }
  }
  return byName;
}

function monthKey(date) {
  if (!date || Number.isNaN(new Date(date).getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit'
  }).formatToParts(new Date(date));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}`;
}

function previousMonthKey() {
  const now = new Date();
  const current = monthKey(now);
  const [year, month] = current.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 2, 15));
  return monthKey(date);
}

function queueWinRecalculation(state) {
  if (state.winnerCalculationVersion >= 3) return 0;
  const relevantMonths = new Set([monthKey(new Date()), previousMonthKey()]);
  let queued = 0;

  for (const match of Object.values(state.matches)) {
    if (!match?.matchId || !relevantMonths.has(monthKey(match.endedAt))) continue;
    // Mecze z tej wersji zostały już sprawdzone według rosteru. Bez tego
    // znacznika kolejna paczka dodałaby je ponownie do kolejki.
    if (Number(match.winnerCalculationVersion || 0) >= 3) continue;
    const pending = state.pendingMatchIds[match.matchId] || {};
    if (pending.recalculateWinner) continue;
    state.pendingMatchIds[match.matchId] = {
      ...pending,
      discoveredAt: pending.discoveredAt || new Date().toISOString(),
      attempts: Number(pending.attempts || 0),
      recalculateWinner: true
    };
    queued += 1;
  }
  return queued;
}

function hasWinnerRecalculationPending(state) {
  return Object.values(state.pendingMatchIds).some(pending => pending?.recalculateWinner === true);
}

function queueCurrentMonthTelemetryBackfill(state) {
  if (state.telemetryCalculationVersion >= 1 || !config.pubg.monthlyStatsTelemetryEnabled) return 0;
  const currentMonth = monthKey(new Date());
  let queued = 0;
  for (const match of Object.values(state.matches)) {
    const category = match.category || matchCategory(match);
    if (!match?.matchId || monthKey(match.endedAt) !== currentMonth ||
      match.telemetryAvailable === true || category === 'excluded') continue;
    const pending = state.pendingMatchIds[match.matchId] || {};
    if (pending.recalculateTelemetry) continue;
    state.pendingMatchIds[match.matchId] = {
      ...pending,
      discoveredAt: pending.discoveredAt || new Date().toISOString(),
      attempts: Number(pending.attempts || 0),
      recalculateTelemetry: true
    };
    queued += 1;
  }
  return queued;
}

function hasTelemetryBackfillPending(state) {
  return Object.values(state.pendingMatchIds).some(pending => pending?.recalculateTelemetry === true);
}

function warsawOffsetMs(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const localAsUtc = Date.UTC(
    Number(values.year), Number(values.month) - 1, Number(values.day),
    Number(values.hour), Number(values.minute), Number(values.second)
  );
  return localAsUtc - date.getTime();
}

function monthStartTime(key) {
  const utcMidnight = new Date(`${key}-01T00:00:00.000Z`);
  return utcMidnight.getTime() - warsawOffsetMs(utcMidnight);
}

function hasFullMonthCoverage(state, key) {
  const startedAt = Date.parse(state.collectionStartedAt || '');
  return Number.isFinite(startedAt) && startedAt <= monthStartTime(key);
}

function matchEndedAt(attributes) {
  const created = Date.parse(attributes?.createdAt || '');
  const duration = Number(attributes?.duration || 0);
  if (!Number.isFinite(created)) return null;
  return new Date(created + Math.max(0, duration) * 1000).toISOString();
}

async function resolvePlayers(players) {
  const byNick = new Map();
  for (const group of chunk(players, 10)) {
    const data = await monthlyRequest(
      `https://api.pubg.com/shards/${config.pubg.region}/players?filter[playerNames]=${encodeURIComponent(group.map(player => player.nick).join(','))}`
    );
    for (const player of data?.data || []) {
      const nick = normalized(player.attributes?.name);
      if (nick) byNick.set(nick, player);
    }
  }
  return byNick;
}

function matchCategory(attributes = {}) {
  const mode = `${attributes.gameMode || ''} ${attributes.matchType || ''}`.toLowerCase();
  if (mode.includes('ranked') || mode.includes('competitive')) return 'ranked';
  // Tryby swobodne, arcade i specjalne nie wchodzą do rankingu miesięcznego.
  if (/(casual|airoyale|arcade|tdm|deathmatch|war|zombie|conquest|esports|custom|event)/.test(mode)) {
    return 'excluded';
  }
  return 'normal';
}

function telemetryUrl(matchData) {
  const assetIds = new Set(
    (matchData?.data?.relationships?.assets?.data || []).map(asset => asset.id)
  );
  const asset = (matchData?.included || []).find(item =>
    item.type === 'asset' && assetIds.has(item.id) && item.attributes?.URL
  );
  return asset?.attributes?.URL || null;
}

function isBotAccount(accountId) {
  return String(accountId || '').toLowerCase().startsWith('ai.');
}

function isHumanCharacter(character) {
  const accountId = String(character?.accountId || '');
  return Boolean(accountId) && !isBotAccount(accountId);
}

function trackedCharacter(character, trackedById, trackedByName) {
  const accountId = String(character?.accountId || '');
  return trackedById.get(accountId) || trackedByName.get(normalized(character?.name));
}

function opposingCharacters(left, right) {
  return Number.isFinite(Number(left?.teamId)) && Number.isFinite(Number(right?.teamId)) &&
    Number(left.teamId) !== Number(right.teamId);
}

async function fetchTelemetry(url) {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip',
      'User-Agent': 'Sentinel Discord Bot monthly statistics'
    }
  });
  if (!response.ok) {
    const error = new Error(`PUBG telemetry ${response.status}: ${response.statusText}`);
    error.status = response.status;
    error.operation = 'pobieranie telemetrii meczu';
    throw error;
  }
  const events = await response.json();
  if (!Array.isArray(events)) {
    const error = new Error('PUBG telemetry ma nieprawidłowy format.');
    error.operation = 'analiza telemetrii meczu';
    throw error;
  }
  return events;
}

function addTelemetryStat(statsByPlayerId, tracked, field, value = 1) {
  if (!tracked?.playerId || !Number.isFinite(Number(value))) return;
  const entry = statsByPlayerId.get(tracked.playerId) || {
    humanKills: 0, humanDamage: 0, humanDeaths: 0
  };
  entry[field] += Number(value);
  statsByPlayerId.set(tracked.playerId, entry);
}

function extractTelemetryStats(events, trackedById, trackedByName) {
  const statsByPlayerId = new Map();
  for (const event of events) {
    if (event?._T === 'LogPlayerKillV2' || event?._T === 'LogPlayerKill') {
      const killer = event.killer || event.finisher;
      const victim = event.victim;
      if (!event.isSuicide && isHumanCharacter(killer) && isHumanCharacter(victim) && opposingCharacters(killer, victim)) {
        addTelemetryStat(statsByPlayerId, trackedCharacter(killer, trackedById, trackedByName), 'humanKills');
        addTelemetryStat(statsByPlayerId, trackedCharacter(victim, trackedById, trackedByName), 'humanDeaths');
      }
      continue;
    }
    if (event?._T === 'LogPlayerTakeDamage') {
      const attacker = event.attacker;
      const victim = event.victim;
      if (isHumanCharacter(attacker) && isHumanCharacter(victim) && opposingCharacters(attacker, victim)) {
        addTelemetryStat(
          statsByPlayerId,
          trackedCharacter(attacker, trackedById, trackedByName),
          'humanDamage',
          Math.max(0, Number(event.damage || 0))
        );
      }
    }
  }
  return statsByPlayerId;
}

function extractClanResults(matchData, trackedById, trackedByName, telemetryStats, telemetryAvailable) {
  const included = Array.isArray(matchData?.included) ? matchData.included : [];
  const participants = included.filter(item => item.type === 'participant');
  const winningRoster = included.find(item =>
    item.type === 'roster' && Number(item.attributes?.stats?.rank) === 1
  );
  const winningParticipantIds = new Set(
    (winningRoster?.relationships?.participants?.data || []).map(participant => participant.id)
  );
  const hasWinningRoster = Boolean(winningRoster);

  return participants.reduce((results, participant) => {
    const stats = participant.attributes?.stats || {};
    // Tak samo jak moduł kurczaków: ID jest podstawą, a nick jest
    // zabezpieczeniem dla meczów, w których API zwróciło inne ID gracza.
    const tracked = trackedById.get(stats.playerId) ||
      trackedByName.get(normalized(stats.name));
    if (!tracked) return results;
    const telemetry = telemetryStats?.get(tracked.playerId) || {
      humanKills: 0, humanDamage: 0, humanDeaths: 0
    };
    results.push({
      playerId: stats.playerId,
      name: tracked.displayName || stats.name || 'Nieznany gracz',
      kills: Number(stats.kills || 0),
      damage: Math.round(Number(stats.damageDealt || 0)),
      assists: Number(stats.assists || 0),
      headshots: Number(stats.headshotKills || 0),
      telemetryAvailable: Boolean(telemetryAvailable),
      humanKills: Number(telemetry.humanKills || 0),
      humanDamage: Math.round(Number(telemetry.humanDamage || 0)),
      humanDeaths: Number(telemetry.humanDeaths || 0),
      // To jest to samo źródło prawdy co w powiadomieniach o kurczaku:
      // zwycięża każdy uczestnik rosteru z miejscem 1.
      won: hasWinningRoster
        ? winningParticipantIds.has(participant.id)
        : Number(stats.winPlace || 0) === 1,
      winPlace: Number(stats.winPlace || 0)
    });
    return results;
  }, []);
}

async function refreshMonthlyStats({ drain = false, discover = true } = {}) {
  if (!config.pubg.monthlyStatsApiKey) {
    throw new Error('Brakuje PUBG_MONTHLY_STATS_API_KEY.');
  }
  // Równoległe wywołania współdzielą ten sam cykl, więc nie zduplikują pobrań.
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const state = loadState();
    state.collectionStartedAt = state.collectionStartedAt || new Date().toISOString();
    const recalculationQueued = queueWinRecalculation(state);
    const telemetryBackfillQueued = queueCurrentMonthTelemetryBackfill(state);
    let trackedById = trackedPlayersMap(state);
    let trackedByName = trackedPlayersByNameMap(trackedById);
    let unresolvedPlayers = [];

    if (discover) {
      const clanPlayers = getClanPlayers();
      const resolved = await resolvePlayers(clanPlayers);
      // Nie ukrywamy różnicy między listą klanu a odpowiedzią PUBG API.
      // Dzięki temu administrator od razu widzi nick wymagający sprawdzenia.
      unresolvedPlayers = clanPlayers
        .filter(player => !resolved.has(normalized(player.nick)))
        .map(player => player.nick);
      const lookback = Math.max(1, Number(config.pubg.monthlyStatsLookback) || 100);
      trackedById = new Map();

      for (const clanPlayer of clanPlayers) {
        const player = resolved.get(normalized(clanPlayer.nick));
        if (!player?.id) continue;
        const tracked = { ...clanPlayer, playerId: player.id };
        trackedById.set(player.id, tracked);
        state.trackedPlayersById[player.id] = {
          nick: clanPlayer.nick,
          displayName: clanPlayer.displayName
        };
        for (const match of (player.relationships?.matches?.data || []).slice(0, lookback)) {
          enqueueMatch(state, match?.id);
        }
      }
      trackedByName = trackedPlayersByNameMap(trackedById);
    }

    // Zapis przed pobieraniem jest kluczowy: mecz znaleziony dziś nie zniknie,
    // nawet jeśli bieżący cykl dojdzie do limitu lub API chwilowo odmówi odpowiedzi.
    writeJson(config.files.monthlyPubgStats, state);

    const configuredLimit = Math.max(1, Number(config.pubg.monthlyStatsMaxMatchesPerRun) || 100);
    const limit = drain ? Number.POSITIVE_INFINITY : configuredLimit;
    let addedMatches = 0;
    let recalculatedMatches = 0;
    let telemetryMatches = 0;
    let scannedMatches = 0;
    let failedMatches = 0;
    const pendingIds = Object.keys(state.pendingMatchIds);

    for (const matchId of pendingIds) {
      if (scannedMatches >= limit) break;
      const pending = state.pendingMatchIds[matchId] || { attempts: 0 };
      try {
        const matchData = await monthlyRequest(
          `https://api.pubg.com/shards/${config.pubg.platform}/matches/${matchId}`
        );
        scannedMatches += 1;
        if (!matchData?.data) {
          delete state.pendingMatchIds[matchId];
          continue;
        }
        const attributes = matchData.data.attributes || {};
        const category = matchCategory(attributes);
        let telemetryStats = new Map();
        let telemetryAvailable = false;
        if (config.pubg.monthlyStatsTelemetryEnabled && category !== 'excluded') {
          const url = telemetryUrl(matchData);
          if (!url) {
            const error = new Error('Brak pliku telemetrii dla meczu rankingowego lub normalnego.');
            error.operation = 'pobieranie telemetrii meczu';
            throw error;
          }
          telemetryStats = extractTelemetryStats(
            await fetchTelemetry(url),
            trackedById,
            trackedByName
          );
          telemetryAvailable = true;
          telemetryMatches += 1;
        }
        const players = extractClanResults(
          matchData,
          trackedById,
          trackedByName,
          telemetryStats,
          telemetryAvailable
        );
        if (players.length) {
          const replacesExistingMatch = Boolean(state.matches[matchId]);
          state.matches[matchId] = {
            matchId,
            endedAt: matchEndedAt(attributes) || attributes.createdAt || new Date().toISOString(),
            mapName: attributes.mapName || null,
            gameMode: attributes.gameMode || null,
            matchType: attributes.matchType || null,
            category,
            telemetryAvailable,
            winnerCalculationVersion: 3,
            players
          };
          if (replacesExistingMatch) recalculatedMatches += 1;
          else addedMatches += 1;
        }
        delete state.pendingMatchIds[matchId];
      } catch (error) {
        pending.attempts = Number(pending.attempts || 0) + 1;
        pending.lastErrorAt = new Date().toISOString();
        state.pendingMatchIds[matchId] = pending;
        failedMatches += 1;
        // Przy limicie zatrzymujemy cykl, zostawiając całą kolejkę do wznowienia.
        if (error.status === 429) {
          writeJson(config.files.monthlyPubgStats, state);
          throw error;
        }
      }
    }

    if (state.winnerCalculationVersion < 3 && !hasWinnerRecalculationPending(state)) {
      state.winnerCalculationVersion = 3;
    }
    if (state.telemetryCalculationVersion < 1 && !hasTelemetryBackfillPending(state)) {
      state.telemetryCalculationVersion = 1;
    }
    writeJson(config.files.monthlyPubgStats, state);
    const result = {
      addedMatches,
      recalculatedMatches,
      telemetryMatches,
      recalculationQueued,
      telemetryBackfillQueued,
      unresolvedPlayers,
      scannedMatches,
      failedMatches,
      pendingMatches: pendingMatchCount(state),
      players: trackedById.size
    };
    console.log(
      `[pubgMonthlyStats] Cykl zakonczony: ${result.addedMatches} nowych, ${result.recalculatedMatches} przeliczonych i ${result.telemetryMatches} z telemetria ` +
      `(${result.scannedMatches} sprawdzonych, ${result.pendingMatches} w kolejce), ` +
      `${result.players} znalezionych klanowiczow PUBG.`
    );
    return result;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

async function drainMonthlyStatsQueue() {
  // Publikacja miesięczna nie omija kolejki tylko dlatego, że standardowy cykl
  // ma limit 100 meczów. Czeka na jej opróżnienie przy limicie 10 RPM.
  let result;
  let discover = true;
  do {
    result = await refreshMonthlyStats({ drain: true, discover });
    discover = false;
  } while (result.pendingMatches > 0 && result.scannedMatches > 0 && result.failedMatches === 0);
  return result;
}

function monthlyRanking(key) {
  const totals = new Map();
  const state = loadState();
  for (const match of Object.values(state.matches)) {
    if (monthKey(match.endedAt) !== key) continue;
    const category = match.category || matchCategory(match);
    for (const player of match.players || []) {
      const id = player.playerId;
      const current = totals.get(id) || {
        name: player.name,
        normalMatches: 0, rankedMatches: 0,
        normalWins: 0, rankedWins: 0,
        performanceMatches: 0, humanKills: 0, humanDamage: 0, humanDeaths: 0
      };
      current.name = player.name || current.name;
      if (category === 'normal') current.normalMatches += 1;
      if (category === 'ranked') current.rankedMatches += 1;

      if ((category === 'normal' || category === 'ranked') && player.telemetryAvailable === true) {
        current.performanceMatches += 1;
        current.humanKills += Number(player.humanKills || 0);
        current.humanDamage += Number(player.humanDamage || 0);
        current.humanDeaths += Number(player.humanDeaths || 0);
      }

      const won = player.won === true ||
        (typeof player.won !== 'boolean' && Number(player.winPlace) === 1);
      if (won && category === 'ranked') {
          current.rankedWins += 1;
      } else if (won && category === 'normal') {
        current.normalWins += 1;
      }
      totals.set(id, current);
    }
  }
  return [...totals.values()].map(player => ({
    ...player,
    humanKillsPerMatch: player.performanceMatches
      ? player.humanKills / player.performanceMatches : 0,
    humanDamagePerMatch: player.performanceMatches
      ? player.humanDamage / player.performanceMatches : 0,
    // Zerowa liczba śmierci jest liczona jako jeden mianownik, aby ranking
    // nie zawierał nieskończonych wartości po pojedynczym meczu.
    humanKd: player.humanKills / Math.max(1, player.humanDeaths)
  }));
}

function topFive(players, field, { minimumPerformanceMatches = false } = {}) {
  const minimum = Math.max(1, Number(config.pubg.monthlyStatsMinPerformanceMatches) || 20);
  return [...players]
    .filter(player => Number(player[field] || 0) > 0 &&
      (!minimumPerformanceMatches || player.performanceMatches >= minimum))
    .sort((left, right) => right[field] - left[field] || left.name.localeCompare(right.name, 'pl'))
    .slice(0, 5);
}

function monthlyClanMatchCount(key) {
  return Object.values(loadState().matches).filter(match =>
    monthKey(match.endedAt) === key &&
    (match.category || matchCategory(match)) !== 'excluded'
  ).length;
}

function roundRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function fillRoundRect(ctx, x, y, width, height, radius, color) {
  ctx.fillStyle = color;
  roundRect(ctx, x, y, width, height, radius);
  ctx.fill();
}

function truncateText(ctx, value, maxWidth) {
  const text = String(value || 'Nieznany gracz');
  if (ctx.measureText(text).width <= maxWidth) return text;
  let shortened = text;
  while (shortened.length > 1 && ctx.measureText(`${shortened}…`).width > maxWidth) {
    shortened = shortened.slice(0, -1);
  }
  return `${shortened}…`;
}

function drawMetricIcon(ctx, type, x, y) {
  // Autorskie, wektorowe piktogramy na siatce 64 px: czytelne także po
  // zmniejszeniu karty w Discordzie, bez zależności od fontów emoji.
  ctx.save();
  ctx.translate(x - 22, y - 22);
  ctx.scale(44 / 64, 44 / 64);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const colors = {
    kills: ['#ff9a88', '#ef5260'], damage: ['#ffe099', '#f59a37'],
    assists: ['#a5f8e8', '#39bcb9'], headshots: ['#e2ccff', '#9f7ee8'],
    kd: ['#b9ddff', '#4c8fe8'],
    normalWins: ['#ffe4a0', '#e6a342'], rankedWins: ['#e2ccff', '#8867d7'],
    wins: ['#ffe4a0', '#e6a342']
  }[type] || ['#ffe4a0', '#e6a342'];
  const gradient = ctx.createLinearGradient(10, 10, 48, 54);
  gradient.addColorStop(0, colors[0]);
  gradient.addColorStop(1, colors[1]);
  const shape = (points, fill = gradient) => {
    ctx.beginPath(); points.forEach(([px, py], i) => i ? ctx.lineTo(px, py) : ctx.moveTo(px, py));
    ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
  };
  const line = (points, color = '#f7f2e8', width = 2) => {
    ctx.beginPath(); points.forEach(([px, py], i) => i ? ctx.lineTo(px, py) : ctx.moveTo(px, py));
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
  };
  const ellipse = (cx, cy, rx, ry, fill, rotation = 0) => {
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, rotation, 0, Math.PI * 2);
    ctx.fillStyle = fill; ctx.fill();
  };
  fillRoundRect(ctx, 0, 0, 64, 64, 13, '#252930');
  if (type === 'kills') {
    // Bok karabinu: kolba, komora, magazynek, chwyt, lufa i przyrządy.
    ctx.translate(32, 32); ctx.rotate(-Math.PI / 7); ctx.translate(-32, -32);
    shape([[5, 26], [17, 29], [21, 23], [44, 23], [44, 34], [23, 34], [15, 39], [5, 39]]);
    shape([[27, 34], [35, 34], [37, 47], [29, 47]], '#d74758');
    shape([[20, 34], [26, 34], [23, 45], [18, 43]], '#ffb9a1');
    fillRoundRect(ctx, 43, 26, 15, 4, 1, '#ffd9c9');
    line([[52, 26], [52, 22]], '#ffd9c9', 3);
    line([[24, 22], [24, 18], [34, 18], [34, 22]], '#ffd9c9', 3);
    line([[29, 27], [39, 27]], '#fff1e9', 2);
    line([[30, 39], [34, 39]], '#8f2938', 2);
  } else if (type === 'damage') {
    // Pocisk wbija się w pękniętą powierzchnię; smugi wskazują kierunek.
    shape([[42, 13], [46, 24], [57, 20], [51, 31], [59, 38], [48, 39], [49, 51], [40, 43], [34, 52], [33, 40], [23, 42], [29, 32], [26, 23], [37, 25]], '#e67932');
    shape([[41, 24], [45, 30], [51, 33], [44, 37], [40, 43], [37, 36], [33, 32]], '#ffe8ad');
    ctx.translate(28, 31); ctx.rotate(-Math.PI / 5); ctx.translate(-28, -31);
    ctx.beginPath(); ctx.moveTo(14, 25); ctx.lineTo(31, 25); ctx.quadraticCurveTo(39, 26, 42, 31);
    ctx.quadraticCurveTo(39, 36, 31, 37); ctx.lineTo(14, 37); ctx.closePath(); ctx.fillStyle = gradient; ctx.fill();
    line([[15, 25], [15, 37]], '#fff0cd', 3);
    line([[22, 28], [30, 28]], '#fff8e7', 2);
    line([[4, 27], [10, 27]], '#ffcf72', 2);
    line([[2, 34], [9, 34]], '#ffcf72', 2);
  } else if (type === 'assists') {
    // Dwie dłonie i mankiety, wyraźny symbol pomocy drużynowej.
    shape([[13, 23], [22, 18], [30, 20], [36, 18], [50, 24], [47, 38], [36, 47], [29, 48], [16, 37]], '#5dd8cf');
    shape([[34, 19], [43, 20], [51, 25], [45, 36], [34, 27], [27, 32], [23, 29]], '#c0fff1');
    line([[23, 29], [27, 32], [34, 27], [45, 36], [44, 40], [40, 40], [39, 44], [35, 44], [33, 48], [28, 47], [20, 39]], '#17676b', 2.5);
    line([[30, 35], [39, 43]], '#17676b', 2);
    line([[27, 40], [34, 46]], '#17676b', 2);
    shape([[5, 19], [18, 24], [12, 42], [3, 38]], '#35a5b0');
    shape([[59, 19], [47, 24], [52, 42], [61, 38]], '#35a5b0');
    ellipse(10, 35, 1.7, 1.7, '#e0fffa'); ellipse(55, 35, 1.7, 1.7, '#e0fffa');
  } else if (type === 'kd') {
    // Dwie sylwetki z podziałką — stosunek eliminacji do śmierci.
    ellipse(22, 22, 7, 8, gradient); shape([[16, 30], [28, 30], [30, 46], [14, 46]], gradient);
    ellipse(43, 22, 7, 8, '#a9b9cd'); shape([[37, 30], [49, 30], [51, 46], [35, 46]], '#a9b9cd');
    line([[28, 19], [37, 19]], '#e9f5ff', 2); line([[32, 14], [32, 24]], '#e9f5ff', 2);
    line([[13, 51], [51, 51]], '#d9ebff', 2);
  } else if (type === 'headshots') {
    // Sylwetka głowy jest osobna od czerwonego celownika.
    ellipse(32, 26, 9, 12, gradient);
    shape([[27, 35], [37, 35], [38, 40], [46, 44], [48, 52], [16, 52], [18, 44], [26, 40]], gradient);
    ctx.beginPath(); ctx.arc(32, 26, 18, 0, Math.PI * 2); ctx.strokeStyle = '#f76f8b'; ctx.lineWidth = 2; ctx.stroke();
    line([[8, 26], [22, 26]], '#fff0f4', 2);
    line([[42, 26], [56, 26]], '#fff0f4', 2);
    line([[32, 3], [32, 15]], '#fff0f4', 2);
    line([[32, 37], [32, 48]], '#fff0f4', 2);
    ellipse(32, 26, 3, 3, '#ff4d72');
  } else if (type === 'rankedWins') {
    // Puchar z koroną oznacza zwycięstwo w grze rankingowej.
    shape([[20, 19], [44, 19], [41, 36], [35, 42], [35, 49], [44, 52], [20, 52], [29, 49], [29, 42], [23, 36]], gradient);
    line([[20, 22], [12, 22], [12, 30], [22, 35]], '#f3e9ff', 3);
    line([[44, 22], [52, 22], [52, 30], [42, 35]], '#f3e9ff', 3);
    shape([[20, 13], [25, 6], [32, 13], [39, 6], [44, 13], [44, 18], [20, 18]], '#f5dcff');
    line([[25, 52], [39, 52]], '#f5dcff', 3);
  } else {
    // Chicken dinner: pieczony kurczak na talerzu, z dwiema udkami.
    ellipse(32, 48, 25, 7, '#c5cbd5'); ellipse(32, 46, 23, 5, '#f1f2f4');
    ellipse(31, 32, 18, 14, gradient, -.2);
    ellipse(23, 27, 9, 4, '#ffe5aa', -.3);
    line([[16, 37], [9, 30]], '#fff0cf', 5);
    ellipse(8, 28, 3, 3, '#fff0cf'); ellipse(11, 26, 3, 3, '#fff0cf');
    ellipse(18, 39, 8, 6, '#c97931', -.6);
    line([[45, 39], [54, 31]], '#fff0cf', 5);
    ellipse(55, 29, 3, 3, '#fff0cf'); ellipse(52, 27, 3, 3, '#fff0cf');
    ellipse(44, 40, 8, 6, '#de913a', .6);
    line([[26, 9], [24, 12], [26, 15]], '#f2c771', 2);
    line([[36, 6], [34, 10], [36, 13]], '#f2c771', 2);
  }
  ctx.restore();
}


function drawRankingPanelPattern(ctx, x, y, width, height) {
  ctx.save();
  roundRect(ctx, x, y, width, height, 10);
  ctx.clip();

  // Subtelna siatka taktyczna: dodaje głębię panelom bez konkurowania z danymi.
  ctx.strokeStyle = 'rgba(190, 211, 230, .055)';
  ctx.lineWidth = 1;
  for (let offset = -height; offset < width; offset += 48) {
    ctx.beginPath();
    ctx.moveTo(x + offset, y + height);
    ctx.lineTo(x + offset + height, y);
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(214, 231, 244, .09)';
  for (let dotX = x + width - 84; dotX < x + width; dotX += 14) {
    for (let dotY = y + 16; dotY < y + height; dotY += 14) {
      ctx.beginPath();
      ctx.arc(dotX, dotY, 1.1, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function drawRankingPanel(ctx, x, y, width, title, icon, players, field, formatter, emptyLabel) {
  const height = 222;
  fillRoundRect(ctx, x, y, width, height, 10, '#343c4b');
  drawRankingPanelPattern(ctx, x, y, width, height);
  drawMetricIcon(ctx, icon, x + 34, y + 30);
  ctx.fillStyle = '#f0f1f3'; ctx.font = '600 20px Arial'; ctx.fillText(title, x + 68, y + 36);
  if (!players.length) {
    ctx.fillStyle = '#aeb7c7'; ctx.font = '600 16px Arial';
    ctx.fillText(emptyLabel || 'Brak wyników w tym okresie', x + 16, y + 103);
    return;
  }
  const medals = ['#e6be4a', '#c4c8d0', '#bd8051', '#8996a8', '#758196'];
  players.forEach((player, index) => {
    const rowY = y + 58 + index * 30;
    fillRoundRect(ctx, x + 12, rowY, 32, 23, 5, index < 3 ? '#202631' : '#2b3442');
    ctx.fillStyle = medals[index]; ctx.font = '700 15px Arial'; ctx.textAlign = 'center';
    ctx.fillText(String(index + 1), x + 28, rowY + 17);
    ctx.textAlign = 'left';
    ctx.fillStyle = index < 3 ? '#f0f1f3' : '#c9d0da'; ctx.font = '600 16px Arial';
    ctx.fillText(truncateText(ctx, player.name, width - 185), x + 57, rowY + 17);
    const value = formatter ? formatter(player) : Math.round(player[field] || 0).toLocaleString('pl-PL');
    ctx.font = '700 15px Arial';
    const valueWidth = Math.max(50, ctx.measureText(value).width + 26);
    const valueX = x + width - valueWidth - 12;
    fillRoundRect(ctx, valueX, rowY, valueWidth, 23, 5, '#202631');
    ctx.fillStyle = '#f0f1f3'; ctx.textAlign = 'center';
    ctx.fillText(value, valueX + valueWidth / 2, rowY + 17);
    ctx.textAlign = 'left';
  });
}

function drawAmbientBackground(ctx, width, height) {
  const base = ctx.createLinearGradient(0, 0, width, height);
  base.addColorStop(0, '#07111a');
  base.addColorStop(.5, '#182236');
  base.addColorStop(1, '#321923');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, width, height);

  const blueGlow = ctx.createRadialGradient(width * .12, height * .8, 0, width * .12, height * .8, width * .7);
  blueGlow.addColorStop(0, 'rgba(30, 159, 183, .30)');
  blueGlow.addColorStop(1, 'rgba(30, 159, 183, 0)');
  ctx.fillStyle = blueGlow; ctx.fillRect(0, 0, width, height);
  const redGlow = ctx.createRadialGradient(width * .86, height * .12, 0, width * .86, height * .12, width * .55);
  redGlow.addColorStop(0, 'rgba(224, 79, 73, .28)');
  redGlow.addColorStop(1, 'rgba(224, 79, 73, 0)');
  ctx.fillStyle = redGlow; ctx.fillRect(0, 0, width, height);

  // Dyskretna, stylizowana panorama pól bitewnych PUBG w tle.
  ctx.fillStyle = 'rgba(5, 12, 20, .45)';
  ctx.beginPath(); ctx.moveTo(0, height * .76); ctx.lineTo(width * .18, height * .56);
  ctx.lineTo(width * .35, height * .72); ctx.lineTo(width * .56, height * .45);
  ctx.lineTo(width * .73, height * .68); ctx.lineTo(width, height * .49);
  ctx.lineTo(width, height); ctx.lineTo(0, height); ctx.closePath(); ctx.fill();
  ctx.fillStyle = 'rgba(160, 195, 215, .08)';
  for (let x = -height; x < width; x += 140) {
    ctx.beginPath(); ctx.moveTo(x, height); ctx.lineTo(x + height, 0); ctx.lineTo(x + height + 2, 0); ctx.lineTo(x + 2, height); ctx.closePath(); ctx.fill();
  }
}

async function drawMonthlyCardBackground(ctx, width, height) {
  const x = 18;
  const y = 18;
  const cardWidth = width - 36;
  const cardHeight = height - 36;

  ctx.save();
  roundRect(ctx, x, y, cardWidth, cardHeight, 26);
  ctx.clip();
  try {
    const background = await loadImage(path.join(config.rootDir, 'assets', 'pubg-monthly-background.png'));
    const scale = Math.max(cardWidth / background.width, cardHeight / background.height);
    const drawWidth = background.width * scale;
    const drawHeight = background.height * scale;
    ctx.drawImage(background, x + (cardWidth - drawWidth) / 2, y + (cardHeight - drawHeight) / 2, drawWidth, drawHeight);
  } catch {
    // Zostawiamy istniejące tło ambientowe, jeśli plik graficzny nie jest dostępny.
  }

  // Żywsza scena PUBG nadal ma delikatną warstwę pod czytelną typografią.
  const shade = ctx.createLinearGradient(x, y, x + cardWidth, y + cardHeight);
  shade.addColorStop(0, 'rgba(6, 21, 31, .64)');
  shade.addColorStop(.5, 'rgba(16, 28, 40, .56)');
  shade.addColorStop(1, 'rgba(53, 20, 29, .64)');
  ctx.fillStyle = shade;
  ctx.fillRect(x, y, cardWidth, cardHeight);
  ctx.restore();
}

async function renderMonthlyStatsBuffer(key) {
  const players = monthlyRanking(key);
  const label = new Date(`${key}-01T12:00:00Z`).toLocaleDateString('pl-PL', {
    month: 'long', year: 'numeric', timeZone: 'Europe/Warsaw'
  });
  const width = 1400;
  const height = 1050;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  drawAmbientBackground(ctx, width, height);
  await drawMonthlyCardBackground(ctx, width, height);
  fillRoundRect(ctx, 18, 18, width - 36, height - 36, 26, 'rgba(27, 35, 49, .24)');
  ctx.strokeStyle = '#667389'; ctx.lineWidth = 2; roundRect(ctx, 18, 18, width - 36, height - 36, 26); ctx.stroke();

  try {
    const logo = await loadImage(path.join(config.rootDir, 'assets', 'clan_logo.png'));
    fillRoundRect(ctx, 52, 52, 86, 86, 14, '#101216');
    ctx.drawImage(logo, 59, 59, 72, 72);
  } catch {
    fillRoundRect(ctx, 52, 52, 86, 86, 14, '#101216');
    drawMetricIcon(ctx, 'wins', 95, 95);
  }
  const minimum = Math.max(1, Number(config.pubg.monthlyStatsMinPerformanceMatches) || 20);
  ctx.fillStyle = '#f1f2f4'; ctx.font = '700 44px Arial'; ctx.fillText('Polish PUBG Legion', 162, 88);
  ctx.fillStyle = '#c0c3cb'; ctx.font = '600 27px Arial'; ctx.fillText('Ranking skuteczności i aktywności klanu Legion', 162, 124);
  ctx.fillStyle = '#abb0ba'; ctx.font = '600 17px Arial';
  ctx.fillText(`MIESIĄC: ${label.toUpperCase()}  •  MECZE KLANU (NORMAL + RANKED): ${monthlyClanMatchCount(key)}`, 52, 174);
  ctx.fillStyle = '#c4d2dc'; ctx.font = '600 15px Arial';
  ctx.fillText(`SKUTECZNOŚĆ: BEZ BOTÓW  •  MINIMUM ${minimum} MECZÓW NORMAL/RANKED`, 52, 202);

  const gap = 22;
  const performanceGap = 18;
  const performanceWidth = (width - 104 - performanceGap * 2) / 3;
  const activityWidth = (width - 104 - gap) / 2;
  const qualified = { minimumPerformanceMatches: true };
  const noQualified = `Minimum ${minimum} meczów`;

  drawRankingPanel(ctx, 52, 236, performanceWidth, 'Kille / mecz', 'kills',
    topFive(players, 'humanKillsPerMatch', qualified), 'humanKillsPerMatch',
    player => player.humanKillsPerMatch.toFixed(2).replace('.', ','), noQualified);
  drawRankingPanel(ctx, 52 + performanceWidth + performanceGap, 236, performanceWidth, 'DMG / mecz', 'damage',
    topFive(players, 'humanDamagePerMatch', qualified), 'humanDamagePerMatch',
    player => Math.round(player.humanDamagePerMatch).toLocaleString('pl-PL'), noQualified);
  drawRankingPanel(ctx, 52 + (performanceWidth + performanceGap) * 2, 236, performanceWidth, 'K/D', 'kd',
    topFive(players, 'humanKd', qualified), 'humanKd',
    player => player.humanKd.toFixed(2).replace('.', ','), noQualified);

  drawRankingPanel(ctx, 52, 480, activityWidth, 'Mecze normalne', 'normalWins',
    topFive(players, 'normalMatches'), 'normalMatches');
  drawRankingPanel(ctx, 52 + activityWidth + gap, 480, activityWidth, 'Mecze ranked', 'rankedWins',
    topFive(players, 'rankedMatches'), 'rankedMatches');
  drawRankingPanel(ctx, 52, 724, activityWidth, 'Wygrane normalne', 'normalWins',
    topFive(players, 'normalWins'), 'normalWins');
  drawRankingPanel(ctx, 52 + activityWidth + gap, 724, activityWidth, 'Wygrane ranked', 'rankedWins',
    topFive(players, 'rankedWins'), 'rankedWins');
  ctx.fillStyle = '#b2b6c0'; ctx.font = '600 15px Arial';
  ctx.fillText('Kille, DMG i K/D liczone wyłącznie przeciw graczom • TOP 3 medalowe, pozycje 4–5 pełne', 52, 1008);
  const powered = 'Powered by Sentinel'; const poweredWidth = ctx.measureText(powered).width;
  ctx.fillText(powered, width - 52 - poweredWidth, 1008);
  return canvas.toBuffer('image/png');
}

async function publishMonthlyRanking(client, key = previousMonthKey()) {
  let state = loadState();
  if (state.publishedMonths[key]) return { published: false, reason: 'already_published' };
  if (!hasFullMonthCoverage(state, key)) {
    const channel = await client.channels.fetch(config.pubg.monthlyStatsStatusChannelId).catch(() => null);
    if (channel?.isTextBased()) {
      const started = state.collectionStartedAt
        ? new Date(state.collectionStartedAt).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw' })
        : 'brak danych';
      await channel.send(
        `⚠️ **Nie opublikowano rankingu PUBG za ${key}.** ` +
        `Monitoring rozpoczął zbieranie danych: **${started}**. ` +
        'Pierwszy pełny miesiąc zostanie opublikowany automatycznie.'
      );
    }
    return { published: false, reason: 'incomplete_month' };
  }

  // Przed zamknięciem miesiąca odczytujemy całą zachowaną kolejkę. Dzięki temu
  // limit standardowego cyklu nie powoduje publikacji z brakującymi meczami.
  const collection = await drainMonthlyStatsQueue();
  if (collection.pendingMatches > 0) {
    const error = new Error('Nie udało się pobrać całej kolejki przed publikacją miesięczną.');
    error.operation = 'zamykanie miesięcznych statystyk';
    throw error;
  }
  state = loadState();
  const channel = await client.channels.fetch(config.pubg.monthlyStatsChannelId).catch(() => null);
  if (!channel?.isTextBased()) throw new Error('Nie znaleziono kanału miesięcznych statystyk PUBG.');
  const imageBuffer = await renderMonthlyStatsBuffer(key);
  await channel.send({ files: [{ attachment: imageBuffer, name: `pubg-top5-${key}.png` }] });
  state.publishedMonths[key] = new Date().toISOString();
  writeJson(config.files.monthlyPubgStats, state);
  return { published: true };
}

async function sendCollectionStatus(client, result) {
  // Brak nowych meczow jest normalny; nie wysylamy wtedy pustych komunikatow
  // co kazdy cykl monitoringu.
  if (!result || result.busy || (result.addedMatches < 1 && result.recalculatedMatches < 1)) {
    return { sent: false };
  }
  const channel = await client.channels.fetch(config.pubg.monthlyStatsStatusChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    throw new Error('Nie znaleziono kanału statusu miesięcznych statystyk PUBG.');
  }
  await channel.send(
    `📥 **Pobrano dane PUBG**\n` +
    `Nowe mecze: **${result.addedMatches}** | Przeliczone mecze: **${result.recalculatedMatches}** | ` +
    `Telemetria: **${result.telemetryMatches || 0}** | Sprawdzone mecze: **${result.scannedMatches}** | ` +
    `W kolejce: **${result.pendingMatches}** | Rozpoznani klanowicze: **${result.players}**` +
    (result.unresolvedPlayers?.length
      ? `\n⚠️ Nie znaleziono w PUBG API: **${result.unresolvedPlayers.join(', ')}**`
      : '')
  );
  return { sent: true };
}

async function sendRateLimitStatus(client, error) {
  if (error?.status !== 429) return { sent: false };
  if (Date.now() - lastRateLimitNotificationAt < RATE_LIMIT_NOTIFICATION_COOLDOWN_MS) {
    return { sent: false, reason: 'cooldown' };
  }

  const channel = await client.channels.fetch(config.pubg.monthlyStatsStatusChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    throw new Error('Nie znaleziono kanału statusu miesięcznych statystyk PUBG.');
  }
  const retryAfter = Number(error.retryAfter);
  const retryMessage = Number.isFinite(retryAfter) && retryAfter > 0
    ? ` PUBG sugeruje ponowienie za około **${Math.ceil(retryAfter)} s**.`
    : '';
  await channel.send(
    `⚠️ **Przekroczono limit zapytań PUBG**\n` +
    `Funkcja: **Miesięczne statystyki PUBG — ${error.operation || 'pobieranie danych'}**.` +
    retryMessage
  );
  lastRateLimitNotificationAt = Date.now();
  return { sent: true };
}

async function refreshAndReport(client) {
  try {
    const result = await refreshMonthlyStats();
    await sendCollectionStatus(client, result);
    return result;
  } catch (error) {
    await sendRateLimitStatus(client, error);
    throw error;
  }
}

async function runBackgroundCollection(client) {
  if (backgroundCollectionPromise) return backgroundCollectionPromise;

  backgroundCollectionPromise = (async () => {
    let discover = true;
    let result;
    do {
      result = await refreshMonthlyStats({ discover });
      await sendCollectionStatus(client, result);
      discover = false;
      // Kontynuujemy zaległą kolejkę od razu, nadal przestrzegając 10 RPM.
      // Nie wchodzimy w pętlę po błędzie, aby ponowić próbę dopiero w kolejnym cyklu.
      if (result.pendingMatches > 0 && result.scannedMatches > 0 && result.failedMatches === 0) {
        await delay(1000);
      } else {
        break;
      }
    } while (true);
    return result;
  })();

  try {
    return await backgroundCollectionPromise;
  } finally {
    backgroundCollectionPromise = null;
  }
}

async function finalizeMonthlyPublication(client) {
  try {
    return await publishMonthlyRanking(client);
  } catch (error) {
    await sendRateLimitStatus(client, error);
    throw error;
  }
}

function setupPubgMonthlyStats(client) {
  client.once('clientReady', () => {
    if (!config.pubg.monthlyStatsApiKey) {
      console.warn('[pubgMonthlyStats] Pomijam: brakuje PUBG_MONTHLY_STATS_API_KEY.');
      return;
    }
    runBackgroundCollection(client)
      .catch(error => sendRateLimitStatus(client, error)
        .catch(() => undefined)
        .finally(() => console.error('[pubgMonthlyStats] Blad pierwszego odswiezenia:', error.message)));
    setInterval(() => {
      runBackgroundCollection(client)
        .catch(error => sendRateLimitStatus(client, error)
          .catch(() => undefined)
          .finally(() => console.error('[pubgMonthlyStats] Blad odswiezenia:', error.message)));
    }, Math.max(60 * 1000, config.pubg.monthlyStatsCheckMs));
    // Publikujemy po pełnym dniu zapasu, aby API zdążyło uwzględnić
    // mecze zakończone pod koniec ostatniego dnia miesiąca.
    cron.schedule('30 17 1 * *', () => {
      finalizeMonthlyPublication(client)
        .catch(error => console.error('[pubgMonthlyStats] Blad publikacji:', error.message));
    }, { timezone: 'Europe/Warsaw' });
  });
}

module.exports = {
  monthlyRanking,
  finalizeMonthlyPublication,
  publishMonthlyRanking,
  renderMonthlyStatsBuffer,
  refreshMonthlyStats,
  runBackgroundCollection,
  isMonthlyStatsCollectionInProgress,
  sendCollectionStatus,
  sendRateLimitStatus,
  setupPubgMonthlyStats
};
