// Wspolny klient PUBG API. Dzieki temu funkcje rang, topki i poziomu klanu
// korzystaja z tych samych naglowkow oraz tej samej obslugi bledow.
const fetch = (...args) => import('node-fetch').then(({ default: fetchImpl }) => fetchImpl(...args));
const { config } = require('./config');

// Jedna kolejka procesu obejmuje wszystkie funkcje bota. Dzięki temu rownolegle
// uruchomione komendy, cron TOP25 i monitoring kurczakow nie nakladaja zapytan.
let requestQueue = Promise.resolve();
let nextRequestAt = 0;

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function requestIntervalMs() {
  const limit = Math.max(1, Number(config.pubg.requestsPerMinute) || 10);
  // Dodatkowy zapas chroni przed roznicami zegarow i ograniczeniem kroczacym API.
  return Math.ceil(60000 / limit) + 500;
}

function queuePubgRequest(request) {
  const scheduled = requestQueue
    .catch(() => undefined)
    .then(async () => {
      const waitMs = Math.max(0, nextRequestAt - Date.now());
      if (waitMs) await delay(waitMs);
      nextRequestAt = Date.now() + requestIntervalMs();
      return request();
    });

  // Niewlasciwa odpowiedz jednej operacji nie blokuje kolejnych w kolejce.
  requestQueue = scheduled.catch(() => undefined);
  return scheduled;
}

function retryDelayMs(value) {
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000);

  const date = Date.parse(value || '');
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 60000;
}

function isMatchRequest(url) {
  try {
    return new URL(url).pathname.includes('/matches/');
  } catch {
    return false;
  }
}

function pubgHeaders() {
  return {
    Authorization: `Bearer ${config.pubg.apiKey}`,
    Accept: 'application/vnd.api+json',
    'User-Agent': 'Sentinel Discord Bot'
  };
}

async function pubgRequest(url, options = {}) {
  if (!config.pubg.apiKey) {
    throw new Error('Brakuje PUBG_API_KEY w konfiguracji');
  }

  const request = async () => {
    let res = await fetch(url, {
      ...options,
      headers: {
        ...pubgHeaders(),
        ...(options.headers || {})
      }
    });

    // Gdy inny proces zuzyje limit przed uruchomieniem nowej wersji bota,
    // zaczekaj zgodnie z naglowkiem API i powtorz tylko to jedno zapytanie.
    if (res.status === 429) {
      const waitMs = retryDelayMs(res.headers.get('retry-after'));
      nextRequestAt = Math.max(nextRequestAt, Date.now() + waitMs);
      await delay(waitMs);
      nextRequestAt = Date.now() + requestIntervalMs();
      res = await fetch(url, {
        ...options,
        headers: {
          ...pubgHeaders(),
          ...(options.headers || {})
        }
      });
    }

    if (res.status === 404) return null;
    if (!res.ok) {
      const error = new Error(`PUBG API ${res.status}: ${res.statusText}`);
      error.status = res.status;
      error.retryAfter = res.headers.get('retry-after');
      throw error;
    }
    return res.json();
  };

  // Endpointy meczow nie sa objete limitem klucza PUBG. Nadal ograniczamy je
  // wspolbieznoscia w funkcji, ktora je pobiera, ale nie blokujemy kolejki 10 RPM.
  return isMatchRequest(url) ? request() : queuePubgRequest(request);
}

async function getCurrentSeason() {
  const data = await pubgRequest(`https://api.pubg.com/shards/${config.pubg.platform}/seasons`);
  const currentSeason = data.data.find(season =>
    season.attributes.isCurrentSeason && season.attributes.isOffseason === false
  );
  return currentSeason?.id || null;
}

async function getPlayerByName(nickname) {
  const data = await pubgRequest(
    `https://api.pubg.com/shards/${config.pubg.region}/players?filter[playerNames]=${encodeURIComponent(nickname)}`
  );
  return data?.data?.[0] || null;
}

async function getPlayersByNames(nicknames) {
  const uniqueNicknames = [...new Set(nicknames.map(name => String(name || '').trim()).filter(Boolean))];
  if (!uniqueNicknames.length) return [];

  const data = await pubgRequest(
    `https://api.pubg.com/shards/${config.pubg.region}/players?filter[playerNames]=${encodeURIComponent(uniqueNicknames.join(','))}`
  );

  return data?.data || [];
}

module.exports = {
  pubgHeaders,
  pubgRequest,
  queuePubgRequest,
  getCurrentSeason,
  getPlayerByName,
  getPlayersByNames
};
