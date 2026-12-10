// TOP25 PUBG dla czlonkow z listaklanu.json. Dane sa cache'owane, bo PUBG API ma limity.
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const { config } = require('../config');
const { readJson, writeJson } = require('../jsonStore');
const { getCurrentSeason, getPlayersByNames, pubgRequest } = require('../pubgApi');
const { RANK_ROLES, compareRankedModes, normalizeRankName, normalizeSubTier, rankImageFileName, resolveRank } = require('../pubgRankUtils');

const tierEmojis = {
  Bronze: '<:Bronze:1425601468039434250>',
  Silver: '<:Silver:1425601548213289093>',
  Gold: '<:Gold:1425601494815735951>',
  Platinum: '<:Platinum:1425601570502082632>',
  Diamond: '<:Diamond:1425601511815254217>',
  Crystal: '<:Crystal:1425601529406165113>'
};
const MATCH_FETCH_CONCURRENCY = 4;
const MAX_CACHED_MATCHES = 5000;
const WORDPRESS_TOP25_URL = 'http://192.168.0.223/wp-json/legion/v1/pubg-top25';
const DIVISIONS = ['', 'I', 'II', 'III', 'IV', 'V'];

function getRankedPlayers(statsCache) {
  return Object.entries(statsCache)
    .map(([nick, entry]) => ({ nick, timestamp: entry.timestamp, ...entry.data }))
    .filter(player => String(player.tier || '').toLowerCase() !== 'unranked')
    .sort((left, right) => right.RP - left.RP);
}

async function publishTop25Snapshot({ statsCache, seasonId, clanMembers, errors }) {
  if (!clanMembers) {
    console.warn('[pubgTop] Pomijam synchronizację WordPressa: lista klanu jest pusta.');
    return;
  }

  const currentEntries = Object.fromEntries(
    Object.entries(statsCache).filter(([, entry]) => entry?.data?.seasonId === seasonId)
  );
  const entries = Object.values(currentEntries);
  if (!entries.length) {
    console.warn('[pubgTop] Pomijam synchronizację WordPressa: brak danych bieżącego sezonu.');
    return;
  }

  try {
    const players = getRankedPlayers(currentEntries).slice(0, 25).map(player => {
      const [tierFromLabel, divisionFromLabel] = String(player.tier || '').trim().split(/\s+/, 2);
      const tier = normalizeRankName(player.rankTier || tierFromLabel);
      const hasDivision = tier !== 'Master' && tier !== 'Survivor';
      const subTier = normalizeSubTier(player.rankSubTier || divisionFromLabel);
      const division = hasDivision ? (/^[1-5]$/.test(subTier) ? Number(subTier) : DIVISIONS.indexOf(subTier)) : 0;
      const rp = Math.round(Number(player.RP));
      if (!RANK_ROLES.includes(tier) || (hasDivision && division < 1) || !Number.isSafeInteger(rp) || rp < 0) {
        throw new Error('Nieprawidłowe dane rankingowe');
      }
      return { name: player.nick, tier, division, rp };
    });
    if (errors.length && !players.length) {
      console.warn('[pubgTop] Pomijam pusty ranking WordPressa: odświeżenie PUBG zakończyło się błędami.');
      return;
    }
    // The date comes from fetched data, including when retrying a cached snapshot.
    const updatedAt = Math.max(...entries.map(entry => Number(entry.timestamp) || 0));
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
      throw new Error('Brak daty aktualizacji rankingu');
    }

    const response = await fetch(WORDPRESS_TOP25_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ generated_at: new Date(updatedAt).toISOString(), season_id: seasonId, players }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    });
    await response.body?.cancel();
    if (!response.ok) {
      console.warn(`[pubgTop] WordPress odrzucił TOP 25 (HTTP ${response.status}).`);
      return;
    }
    console.log(`[pubgTop] Zapisano TOP 25 w WordPressie: ${players.length} pozycji, dane ${entries.length}/${clanMembers} graczy.`);
  } catch (error) {
    console.warn(`[pubgTop] Nie udało się zsynchronizować TOP 25 z WordPressem (${error.name}).`);
  }
}

function normalizeNickname(value) {
  return String(value || '').trim();
}

function chunk(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

function getClanPlayers() {
  const clanData = readJson(config.files.clanMembers, {});
  const members = Array.isArray(clanData?.members) ? clanData.members : [];
  const seen = new Set();

  const players = members.reduce((result, member) => {
    // listaklanu.json jest zrodlem nickow PUBG: username jest nickiem z gry.
    // Dodatkowe pola zostaja tylko dla zgodnosci z ewentualnymi przyszlymi wpisami.
    const nick = normalizeNickname(
      member?.pubgNick || member?.pubgName || member?.username
    );
    const key = nick.toLowerCase();
    if (!nick) return result;
    if (seen.has(key)) return result;

    seen.add(key);
    result.push({
      nick,
      displayName: normalizeNickname(member?.username) || nick,
      discordId: member?.id || null
    });
    return result;
  }, []);

  return players;
}

async function getPlayerRankedStats(playerId, seasonId) {
  return pubgRequest(
    `https://api.pubg.com/shards/${config.pubg.platform}/players/${playerId}/seasons/${seasonId}/ranked`
  );
}

function isRankedMatch(matchData) {
  const attrs = matchData?.data?.attributes || {};
  const gameMode = String(attrs.gameMode || '').toLowerCase();
  const matchType = String(attrs.matchType || '').toLowerCase();
  return gameMode.includes('ranked') || gameMode.includes('competitive') ||
    matchType.includes('ranked') || matchType.includes('competitive');
}

function getWinningPlayerIds(matchData) {
  if (!isRankedMatch(matchData)) return [];

  const included = Array.isArray(matchData?.included) ? matchData.included : [];
  const participants = new Map(
    included
      .filter(item => item.type === 'participant')
      .map(item => [item.id, item])
  );
  const winningRoster = included.find(item =>
    item.type === 'roster' && Number(item.attributes?.stats?.rank) === 1
  );
  if (!winningRoster) return [];

  return (winningRoster.relationships?.participants?.data || [])
    .map(reference => participants.get(reference.id)?.attributes?.stats?.playerId)
    .filter(Boolean);
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function collectRankedMatchWins(players) {
  const matchCache = readJson(config.files.topMatchCache, {});
  const matchIds = [...new Set(players.flatMap(player =>
    (player.relationships?.matches?.data || []).map(match => match.id).filter(Boolean)
  ))];
  const missingMatchIds = matchIds.filter(matchId => !matchCache[matchId]);

  await mapWithConcurrency(missingMatchIds, MATCH_FETCH_CONCURRENCY, async matchId => {
    try {
      const matchData = await pubgRequest(
        `https://api.pubg.com/shards/${config.pubg.platform}/matches/${matchId}`
      );
      matchCache[matchId] = {
        savedAt: Date.now(),
        ranked: isRankedMatch(matchData),
        winnerPlayerIds: getWinningPlayerIds(matchData)
      };
    } catch (error) {
      console.warn(`[pubgTop] Nie udalo sie pobrac meczu ${matchId}: ${error.message}`);
    }
  });

  const cacheIds = Object.keys(matchCache);
  if (cacheIds.length > MAX_CACHED_MATCHES) {
    cacheIds
      .sort((left, right) => Number(matchCache[left]?.savedAt || 0) - Number(matchCache[right]?.savedAt || 0))
      .slice(0, cacheIds.length - MAX_CACHED_MATCHES)
      .forEach(matchId => delete matchCache[matchId]);
  }
  writeJson(config.files.topMatchCache, matchCache);

  const winsByPlayerId = new Map(players.map(player => [player.id, 0]));
  for (const matchId of matchIds) {
    for (const playerId of matchCache[matchId]?.winnerPlayerIds || []) {
      if (winsByPlayerId.has(playerId)) {
        winsByPlayerId.set(playerId, winsByPlayerId.get(playerId) + 1);
      }
    }
  }
  return { winsByPlayerId, matchCache };
}

function updateSeasonWins({ player, playerData, previousEntry, seasonId, matchCache }) {
  const previousData = previousEntry?.data || {};
  const sameSeason = previousData.seasonId === seasonId;
  const countedMatchIds = new Set(sameSeason && Array.isArray(previousData.countedSeasonMatchIds)
    ? previousData.countedSeasonMatchIds
    : []);
  let seasonWins = sameSeason ? Number(previousData.seasonWins) || 0 : 0;

  // Zliczamy dany mecz tylko raz. Nieoznaczone rekordy zostaja poza zbiorem,
  // aby kolejna aktualizacja mogla sprobowac ponownie po chwilowym bledzie API.
  for (const match of player.relationships?.matches?.data || []) {
    const matchId = match?.id;
    const cachedMatch = matchCache[matchId];
    if (!matchId || countedMatchIds.has(matchId) || !cachedMatch) continue;
    countedMatchIds.add(matchId);
    // Wczesniejszy cache przechowywal tylko zwyciezcow Ranked, wiec nadal jest
    // bezpieczny: pusta lista oznacza brak wygranej rankingowej.
    const isRankedWin = cachedMatch.ranked === true ||
      (typeof cachedMatch.ranked !== 'boolean' && cachedMatch.winnerPlayerIds?.includes(player.id));
    if (isRankedWin && cachedMatch.winnerPlayerIds?.includes(player.id)) seasonWins += 1;
  }

  playerData.seasonId = seasonId;
  playerData.seasonWins = seasonWins;
  playerData.countedSeasonMatchIds = [...countedMatchIds].slice(-1000);
  playerData.wins = seasonWins;
  playerData.winRate = playerData.matches
    ? `${(seasonWins / playerData.matches * 100).toFixed(1)}%`
    : '0%';
}

async function generateTopka({ force = false } = {}) {
  console.log('[pubgTop] Odswiezam cache PUBG...');
  const clanPlayers = getClanPlayers();
  const statsCache = readJson(config.files.statsCache, {});
  const seasonId = await getCurrentSeason();
  const now = Date.now();
  const results = [];
  const errors = [];

  if (!seasonId) {
    console.log('[pubgTop] Nie udalo sie pobrac aktualnego sezonu.');
    return {
      results,
      errors: [{ nick: 'sezon', message: 'Nie znaleziono aktualnego sezonu PUBG.' }],
      clanMembers: clanPlayers.length
    };
  }

  const playersToFetch = [];
  for (const member of clanPlayers) {
    const { nick } = member;
    const cacheEntry = statsCache[nick];
    if (!force && cacheEntry?.data?.seasonId === seasonId && now - cacheEntry.timestamp < config.pubg.statsCacheTtlMs) {
      results.push({ nick, ...cacheEntry.data });
      continue;
    }
    playersToFetch.push(member);
  }

  // API pozwala wyszukac do 10 graczy jednym zapytaniem. Wspolny klient PUBG
  // kolejuje kazde zapytanie wszystkich funkcji bota w limicie darmowego API.
  const playersByNick = new Map();
  for (const group of chunk(playersToFetch, 10)) {
    try {
      const foundPlayers = await getPlayersByNames(group.map(member => member.nick));
      for (const player of foundPlayers) {
        const name = normalizeNickname(player?.attributes?.name).toLowerCase();
        if (name) playersByNick.set(name, player);
      }
    } catch (error) {
      for (const member of group) errors.push({ nick: member.nick, message: error.message });
    }
  }

  const refreshedPlayers = [];
  for (const member of playersToFetch) {
    const { nick, displayName, discordId } = member;
    const player = playersByNick.get(nick.toLowerCase());
    if (!player) {
      if (!errors.some(error => error.nick === nick)) {
        errors.push({ nick, message: 'Nie znaleziono gracza PUBG.' });
      }
      continue;
    }

    try {
      const stats = await getPlayerRankedStats(player.id, seasonId);
      const ranked = stats?.data?.attributes?.rankedGameModeStats || {};

      let totalMatches = 0;
      let totalWins = 0;
      let totalKills = 0;
      let totalDeaths = 0;
      let bestMode = null;

      // PUBG API zwraca zwykle klucze solo/duo/squad oraz warianty -fpp.
      // Poprzednia wersja sprawdzala bledne warianty -tpp, przez co pomijala
      // prawidlowe dane, np. { squad: { roundsPlayed: 11, ... } }.
      for (const modeData of Object.values(ranked)) {
        if (!modeData || typeof modeData !== 'object') continue;
        totalMatches += modeData.roundsPlayed || 0;
        totalWins += modeData.wins || 0;
        totalKills += modeData.kills || 0;
        totalDeaths += modeData.deaths || 0;
        if (!bestMode || compareRankedModes(modeData, bestMode) > 0) {
          bestMode = modeData;
        }
      }

      // Brak meczow ranked w aktualnym sezonie nie oznacza, ze nick jest
      // nieprawidlowy. Taki czlonek musi zostac na liscie jako Unranked.
      const rank = resolveRank(bestMode || {});
      const tierEmoji = tierEmojis[rank.tier] || '';
      const playerData = {
        displayName,
        discordId,
        RP: rank.rankPoint || 0,
        tier: rank.label,
        rankTier: rank.tier,
        rankSubTier: rank.subTier,
        tierEmoji,
        matches: totalMatches,
        // Zapisywane jako zapas na wypadek chwilowego bledu pobierania historii meczow.
        wins: totalWins,
        kills: totalKills,
        deaths: totalDeaths,
        KD: totalDeaths ? (totalKills / totalDeaths).toFixed(2) : '0.00',
        winRate: totalMatches ? `${(totalWins / totalMatches * 100).toFixed(1)}%` : '0%'
      };

      refreshedPlayers.push({ nick, player, playerData });
    } catch (error) {
      console.log(`[pubgTop] ${nick}: ${error.message}`);
      errors.push({ nick, message: error.message });
    }
  }

  if (refreshedPlayers.length) {
    const { matchCache } = await collectRankedMatchWins(refreshedPlayers.map(item => item.player));
    for (const { nick, player, playerData } of refreshedPlayers) {
      updateSeasonWins({
        player,
        playerData,
        previousEntry: statsCache[nick],
        seasonId,
        matchCache
      });
      statsCache[nick] = { timestamp: now, data: playerData };
      results.push({ nick, ...playerData });
      console.log(`[pubgTop] ${nick} - ${playerData.RP} RP`);
    }
  }

  const validMembers = new Set(clanPlayers.map(member => member.nick));
  for (const nick in statsCache) {
    if (!validMembers.has(nick)) delete statsCache[nick];
  }
  writeJson(config.files.statsCache, statsCache);
  await publishTop25Snapshot({
    statsCache,
    seasonId,
    clanMembers: clanPlayers.length,
    errors
  });
  return { results, errors, clanMembers: clanPlayers.length };
}

function roundRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x, y + height - r);
  ctx.quadraticCurveTo(x, y + height, x + r, y + height);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function fillRoundRect(ctx, x, y, width, height, radius, color) {
  ctx.fillStyle = color;
  roundRect(ctx, x, y, width, height, radius);
  ctx.fill();
}

function strokeRoundRect(ctx, x, y, width, height, radius, color, lineWidth = 1) {
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  roundRect(ctx, x, y, width, height, radius);
  ctx.stroke();
}

function truncateText(ctx, value, maxWidth) {
  const text = String(value || '');
  if (ctx.measureText(text).width <= maxWidth) return text;
  let result = text;
  while (result.length > 1 && ctx.measureText(`${result}…`).width > maxWidth) result = result.slice(0, -1);
  return `${result}…`;
}

function formatUpdatedAt(entries) {
  const timestamp = Math.max(...entries.map(entry => Number(entry.timestamp) || 0));
  return timestamp
    ? new Date(timestamp).toLocaleString('pl-PL', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: 'Europe/Warsaw'
    })
    : 'brak danych';
}

function rankImagePath(player) {
  const [tierFromLabel, subTierFromLabel] = String(player.tier || '').split(/\s+/, 2);
  const fileName = rankImageFileName(player.rankTier || tierFromLabel, player.rankSubTier || subTierFromLabel);
  if (!fileName) return null;

  const filePath = path.join(config.rootDir, 'assets', 'Rangi', fileName);
  return fs.existsSync(filePath) ? filePath : null;
}

async function renderTop25Buffer() {
  const data = readJson(config.files.statsCache, {});
  const rankedResults = getRankedPlayers(data);
  if (!rankedResults.length) {
    return null;
  }

  const top25 = rankedResults.slice(0, 25);

  const { createCanvas, loadImage } = require('canvas');
  const width = 1200;
  const height = Math.max(480, 276 + top25.length * 50 + 92);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  const colors = {
    page: '#0f1014', card: '#2f3238', border: '#41454e', row: '#3a3d44', rowAlt: '#34373e',
    rank: '#25282e', text: '#f2f3f5', muted: '#b7bbc4', muted2: '#8c929e', gold: '#f2a900', red: '#e04747'
  };
  ctx.fillStyle = colors.page;
  ctx.fillRect(0, 0, width, height);
  fillRoundRect(ctx, 18, 18, width - 36, height - 36, 26, colors.card);
  strokeRoundRect(ctx, 18, 18, width - 36, height - 36, 26, colors.border, 2);

  const accent = ctx.createLinearGradient(0, 18, width, 18);
  accent.addColorStop(0, colors.red);
  accent.addColorStop(.52, colors.gold);
  accent.addColorStop(1, colors.red);
  ctx.fillStyle = accent;
  ctx.fillRect(44, 43, width - 88, 5);
  ctx.fillStyle = colors.gold;
  ctx.font = '700 18px Arial';
  ctx.fillText('POLISH PUBG LEGION  •  RANKING KLANU LEGION', 54, 87);
  ctx.fillStyle = colors.text;
  ctx.font = '900 50px Arial';
  ctx.fillText('TOP 25 • PUBG RANKED', 54, 144);
  ctx.fillStyle = colors.muted;
  ctx.font = '400 18px Arial';
  ctx.fillText(`Aktualizacja: ${formatUpdatedAt(Object.values(data))}  •  Platforma: ${String(config.pubg.platform).toUpperCase()}`, 56, 179);

  const headY = 214;
  fillRoundRect(ctx, 44, headY, width - 88, 48, 9, colors.rank);
  ctx.fillStyle = colors.muted;
  ctx.font = '700 15px Arial';
  ctx.fillText('MIEJSCE', 68, headY + 30);
  ctx.fillText('GRACZ', 174, headY + 30);
  ctx.fillText('RANGA', 520, headY + 30);
  ctx.fillText('RP', 740, headY + 30);
  ctx.fillText('K/D', 830, headY + 30);
  ctx.fillText('WYGRANE', 920, headY + 30);
  ctx.fillText('MECZE', 1042, headY + 30);

  const startY = 276;
  const rowHeight = 45;
  const gap = 5;
  const rankImageCache = new Map();
  for (const [index, player] of top25.entries()) {
    const y = startY + index * (rowHeight + gap);
    const medal = index === 0 ? '#f2c94c' : index === 1 ? '#c5cad3' : index === 2 ? '#d1884e' : colors.muted2;
    fillRoundRect(ctx, 44, y, width - 88, rowHeight, 8, index % 2 ? colors.rowAlt : colors.row);
    fillRoundRect(ctx, 54, y + 6, 86, rowHeight - 12, 6, colors.rank);
    ctx.fillStyle = medal;
    ctx.font = '800 19px Arial';
    ctx.fillText(`#${String(index + 1).padStart(2, '0')}`, 70, y + 29);
    ctx.fillStyle = colors.text;
    ctx.font = '700 19px Arial';
    ctx.fillText(truncateText(ctx, player.displayName || player.nick, 340), 174, y + 29);
    const imagePath = rankImagePath(player);
    let rankImage = null;
    if (imagePath) {
      if (!rankImageCache.has(imagePath)) {
        rankImageCache.set(imagePath, loadImage(imagePath).catch(() => null));
      }
      rankImage = await rankImageCache.get(imagePath);
    }
    if (rankImage) ctx.drawImage(rankImage, 520, y + 5, 35, 35);
    ctx.fillStyle = colors.muted;
    ctx.font = '600 17px Arial';
    ctx.fillText(truncateText(ctx, player.tier || 'Unranked', rankImage ? 150 : 190), rankImage ? 563 : 520, y + 29);
    ctx.fillStyle = colors.gold;
    ctx.font = '800 19px Arial';
    ctx.fillText(String(Math.round(Number(player.RP) || 0)), 740, y + 29);
    ctx.fillStyle = colors.text;
    ctx.fillText(String(player.KD || '0.00'), 830, y + 29);
    ctx.fillText(String(player.wins || 0), 954, y + 29);
    ctx.fillText(String(player.matches || 0), 1042, y + 29);
  }

  ctx.fillStyle = colors.muted2;
  ctx.font = '400 15px Arial';
  ctx.fillText(`Ranking obejmuje ${rankedResults.length} graczy z ranga. Wygrane sa sumowane w biezacym sezonie.`, 54, height - 54);
  ctx.fillStyle = colors.gold;
  ctx.font = '700 15px Arial';
  const footer = 'POLISH PUBG LEGION';
  ctx.fillText(footer, width - 54 - ctx.measureText(footer).width, height - 54);

  const buffer = canvas.toBuffer('image/png');
  return buffer;
}

async function sendTop25Image(message) {
  const buffer = await renderTop25Buffer();
  if (!buffer) {
    await message.reply('Brak danych w cache. Uzyj najpierw `/topka odswiez`.');
    return;
  }
  await message.channel.send({ files: [{ attachment: buffer, name: 'top25.png' }] });
}

function setupPubgTop(client) {
  cron.schedule('0 5,16 * * *', () => {
    generateTopka().catch(error => console.error('[pubgTop] Blad cron:', error));
  });
}

module.exports = {
  setupPubgTop,
  generateTopka,
  renderTop25Buffer
};
