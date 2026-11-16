const axios = require('axios');
const cron = require('node-cron');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const { config } = require('../config');
const { readJson, writeJson } = require('../jsonStore');

const CHEAPSHARK_API = 'https://www.cheapshark.com/api/1.0';
const EPIC_FREE_GAMES_API = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions';
const STEAM_STORE = 'https://store.steampowered.com';
const STEAM_ITEMS_API = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/';
const MIN_STEAM_RATING = 80;
const MIN_STEAM_REVIEWS = 500;
const MAX_PAID_POSTS_PER_DAY = 2;
const CHEAPSHARK_HEADERS = {
  // CheapShark odrzuca obecnie generyczny User-Agent wysylany przez axios (HTTP 400).
  'User-Agent': 'Sentinel-Discord-Bot/1.0 (game-deals feature)'
};

let cheapSharkStoresCache = null;
let isChecking = false;

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 120);
}

function readState() {
  const state = readJson(config.files.gameDeals, {
    settings: {},
    seenOffers: {},
    lastCheckedAt: null
  });

  const settings = state.settings && typeof state.settings === 'object' ? { ...state.settings } : {};
  // Jednorazowa zmiana dotychczasowego progu Sentinela. Późniejsze ustawienia z Discorda mają pierwszeństwo.
  if (!state.paidFiltersMigrated && settings.minDiscount === 75) settings.minDiscount = 50;

  return {
    settings,
    paidFiltersMigrated: true,
    paidPosts: state.paidPosts || null,
    seenOffers: state.seenOffers && typeof state.seenOffers === 'object' ? state.seenOffers : {},
    lastCheckedAt: state.lastCheckedAt || null
  };
}

function getSettings(state = readState()) {
  return {
    enabled: state.settings.enabled ?? config.gameDeals.enabled,
    channelId: state.settings.channelId || config.gameDeals.channelId,
    cron: state.settings.cron || config.gameDeals.cron,
    timezone: state.settings.timezone || config.gameDeals.timezone,
    minDiscount: clampNumber(state.settings.minDiscount, 0, 100, config.gameDeals.minDiscount),
    minSteamRating: MIN_STEAM_RATING,
    minSteamReviews: MIN_STEAM_REVIEWS,
    maxPaidPostsPerDay: MAX_PAID_POSTS_PER_DAY,
    maxPrice: clampNumber(state.settings.maxPrice, 0, 10000, config.gameDeals.maxPrice),
    maxPostsPerRun: clampNumber(state.settings.maxPostsPerRun, 1, 6, config.gameDeals.maxPostsPerRun),
    maxSeenOffers: clampNumber(state.settings.maxSeenOffers, 100, 10000, config.gameDeals.maxSeenOffers),
    locale: state.settings.locale || config.gameDeals.locale,
    country: state.settings.country || config.gameDeals.country
  };
}

function writeState(state) {
  writeJson(config.files.gameDeals, state);
}

function updateGameDealsSettings(updates) {
  const state = readState();
  state.settings = {
    ...state.settings,
    ...updates
  };
  writeState(state);
  return getSettings(state);
}

function resetSeenOffers() {
  const state = readState();
  state.seenOffers = {};
  state.lastCheckedAt = null;
  writeState(state);
}

function getGameDealsStatus() {
  const state = readState();
  const settings = getSettings(state);
  return {
    settings,
    seenCount: Object.keys(state.seenOffers).length,
    lastCheckedAt: state.lastCheckedAt
  };
}

async function fetchCheapSharkStores() {
  if (cheapSharkStoresCache) return cheapSharkStoresCache;

  const response = await axios.get(`${CHEAPSHARK_API}/stores`, {
    headers: CHEAPSHARK_HEADERS,
    timeout: 10000
  });

  cheapSharkStoresCache = Array.isArray(response.data) ? response.data : [];
  return cheapSharkStoresCache;
}

function findCheapSharkTargets(stores) {
  const activeStores = stores.filter(store => String(store.isActive) !== '0');
  const steam = activeStores.find(store => String(store.storeName || '').toLowerCase() === 'steam');
  const epic = activeStores.find(store => String(store.storeName || '').toLowerCase().includes('epic'));

  return [
    {
      key: 'steam',
      label: 'Steam',
      storeId: steam?.storeID || '1'
    },
    {
      key: 'epic',
      label: 'Epic Games Store',
      storeId: epic?.storeID || '25'
    }
  ];
}

function formatCheapSharkPrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price)) return 'brak ceny';
  if (price <= 0) return '0.00 USD';
  return `${price.toFixed(2)} USD`;
}

function getCheapSharkDealUrl(dealId) {
  if (typeof dealId !== 'string' || !dealId) return null;

  try {
    // CheapShark zwraca już zakodowane dealID. Ujednolicamy też surowe identyfikatory.
    const query = new URLSearchParams({ dealID: decodeURIComponent(dealId) });
    return `https://www.cheapshark.com/redirect?${query}`;
  } catch {
    return null;
  }
}

function normalizeCheapSharkDeal(deal, target, settings) {
  const normalPrice = Number(deal.normalPrice);
  const salePrice = Number(deal.salePrice);
  const savings = Number(deal.savings);
  const reviewPercent = Number(deal.steamRatingPercent);
  const reviewCount = Number(deal.steamRatingCount);
  const steamAppId = String(deal.steamAppID || '');

  if (!deal.title || !/^[1-9]\d*$/.test(steamAppId)) return null;
  if (!Number.isFinite(normalPrice) || !Number.isFinite(salePrice) ||
      salePrice <= 0 || salePrice >= normalPrice || salePrice > settings.maxPrice) return null;
  if (!Number.isFinite(savings) || savings < settings.minDiscount) return null;
  if (!Number.isFinite(reviewPercent) || reviewPercent < settings.minSteamRating ||
      !Number.isFinite(reviewCount) || reviewCount < settings.minSteamReviews) return null;

  const url = getCheapSharkDealUrl(deal.dealID);
  if (!url) return null;

  return {
    dedupeKey: target.key === 'steam' ? `steam:${steamAppId}` : `epic:${normalizeTitle(deal.title)}`,
    source: target.label,
    sourceKey: target.key,
    kind: 'discount',
    title: deal.title,
    originalPrice: formatCheapSharkPrice(normalPrice),
    salePrice: formatCheapSharkPrice(salePrice),
    discountPercent: Math.round(savings),
    reviewPercent,
    reviewCount,
    image: deal.thumb || null,
    url,
    steamAppId
  };
}

async function fetchSteamItems(appIds, settings) {
  const items = new Map();
  const ids = [...new Set(appIds)];
  for (let offset = 0; offset < ids.length; offset += 40) {
    const { data } = await axios.get(STEAM_ITEMS_API, {
      params: {
        input_json: JSON.stringify({
          ids: ids.slice(offset, offset + 40).map(appid => ({ appid: Number(appid) })),
          context: { language: 'polish', country_code: settings.country, steam_realm: 1 },
          data_request: { include_assets: true, include_all_purchase_options: true, include_best_purchase_option: true }
        })
      },
      timeout: 10000
    });
    if (!Array.isArray(data?.response?.store_items)) {
      throw new Error('Steam zwrócił nieprawidłowe dane gier.');
    }
    for (const item of data.response.store_items) {
      // Protobuf pomija domyślną wartość typu 0, która oznacza pełną grę.
      if (item.success === 1 && item.visible !== false &&
          !item.unvailable_for_country_restriction && (item.type ?? 0) === 0) {
        items.set(String(item.appid), item);
      }
    }
  }
  return items;
}

function getSteamImage(item) {
  const { asset_url_format: path, header } = item.assets || {};
  if (!path?.includes('${FILENAME}') || !header) return null;
  return `https://shared.akamai.steamstatic.com/store_item_assets/${path.replace('${FILENAME}', header)}`;
}

async function fetchCheapSharkTarget(target, settings) {
  const offers = [];
  const pageSize = 60;
  for (let pageNumber = 0; pageNumber < 2; pageNumber += 1) {
    const { data, headers } = await axios.get(`${CHEAPSHARK_API}/deals`, {
      headers: CHEAPSHARK_HEADERS,
      params: {
        storeID: target.storeId,
        upperPrice: settings.maxPrice,
        onSale: 1,
        steamRating: settings.minSteamRating,
        minimumReviewCount: settings.minSteamReviews,
        sortBy: 'ReviewCount',
        pageNumber,
        pageSize
      },
      timeout: 10000
    });

    if (!Array.isArray(data)) throw new Error(`CheapShark zwrócił nieprawidłowe dane dla ${target.label}.`);
    for (const deal of data) {
      const offer = normalizeCheapSharkDeal(deal, target, settings);
      if (offer) offers.push(offer);
    }
    if (data.length < pageSize || Number(headers?.['x-total-page-count']) <= pageNumber + 1) break;
  }
  return offers;
}

async function fetchCheapSharkDeals(settings) {
  const targets = findCheapSharkTargets(await fetchCheapSharkStores());
  const offers = await collectOffers(targets.map(target => fetchCheapSharkTarget(target, settings)));
  const items = await fetchSteamItems(offers.map(offer => offer.steamAppId), settings);
  const confirmed = [];
  for (const offer of offers) {
    const item = items.get(offer.steamAppId);
    if (!item || item.is_free) continue;
    if (offer.sourceKey === 'steam') {
      const price = item.self_purchase_option || item.best_purchase_option;
      if (!price?.formatted_original_price || !price.formatted_final_price ||
          !(Number(price.final_price_in_cents) > 0) || !(Number(price.discount_pct) >= settings.minDiscount) ||
          price.bundleid || price.recurrence_info || price.is_commercial_license) continue;
      offer.originalPrice = price.formatted_original_price;
      offer.salePrice = price.formatted_final_price;
      offer.discountPercent = Number(price.discount_pct);
    }
    offer.image = getSteamImage(item) || offer.image;
    confirmed.push(offer);
  }
  return confirmed;
}

function getEpicImage(item) {
  const images = Array.isArray(item.keyImages) ? item.keyImages : [];
  const preferredTypes = ['OfferImageWide', 'DieselStoreFrontWide', 'Thumbnail', 'DieselStoreFrontTall'];

  for (const type of preferredTypes) {
    const image = images.find(entry => entry.type === type && entry.url);
    if (image) return image.url;
  }

  return images.find(entry => entry.url)?.url || null;
}

function getEpicSlug(item) {
  const mappings = Array.isArray(item.catalogNs?.mappings) ? item.catalogNs.mappings : [];
  const productPage = mappings.find(mapping => mapping.pageType === 'productHome')?.pageSlug;
  const slug = productPage || item.productSlug || item.offerMappings?.[0]?.pageSlug || item.urlSlug || '';
  return slug.match(/^([\w-]+)(?:\/home)?$/)?.[1];
}

function getEpicPromotion(item) {
  const promotions = item.promotions?.promotionalOffers;
  if (!Array.isArray(promotions)) return null;

  const now = Date.now();
  for (const group of promotions) {
    for (const promo of Array.isArray(group.promotionalOffers) ? group.promotionalOffers : []) {
      const startAt = Date.parse(promo.startDate || '');
      const endAt = Date.parse(promo.endDate || '');
      if (Number.isFinite(startAt) && Number.isFinite(endAt) && startAt <= now && now < endAt) {
        return { startAt, endAt };
      }
    }
  }

  return null;
}

function normalizeEpicFreeGame(item, settings) {
  const isBaseGame = item.offerType === 'BASE_GAME' ||
    item.categories?.some(category => category.path === 'games/edition/base');
  if (!item.title || !isBaseGame) return null;
  const totalPrice = item.price?.totalPrice;
  const promotion = getEpicPromotion(item);
  if (!promotion || !(totalPrice?.originalPrice > 0) || totalPrice.discountPrice == null ||
      Number(totalPrice.discountPrice) !== 0) return null;

  const slug = getEpicSlug(item);
  const language = String(settings.locale || 'pl-PL').split('-')[0] || 'pl';
  const url = slug
    ? `https://store.epicgames.com/${language}/p/${slug}`
    : `https://store.epicgames.com/${language}/free-games`;

  return {
    dedupeKey: `epic:keep:${item.id || slug || normalizeTitle(item.title)}:${promotion.startAt}`,
    legacyKey: `epic:${normalizeTitle(item.title)}`,
    source: 'Epic Games Store',
    kind: 'keep',
    title: item.title,
    originalPrice: totalPrice.fmtPrice?.originalPrice,
    discountPercent: 100,
    image: getEpicImage(item),
    url,
    startsAt: promotion.startAt,
    endsAt: promotion.endAt
  };
}

async function fetchEpicFreeGames(settings) {
  const response = await axios.get(EPIC_FREE_GAMES_API, {
    params: {
      locale: settings.locale,
      country: settings.country,
      allowCountries: settings.country
    },
    timeout: 10000
  });

  const elements = response.data?.data?.Catalog?.searchStore?.elements;
  if (!Array.isArray(elements)) throw new Error('Epic zwrócił nieprawidłowe dane promocji.');

  return elements
    .map(item => normalizeEpicFreeGame(item, settings))
    .filter(Boolean);
}

async function fetchSteamWeekendCandidates(settings) {
  const { data } = await axios.get(`${STEAM_STORE}/contenthub/ajaxgetcontenthubspecials`, {
    params: { l: 'english', cc: settings.country },
    timeout: 10000
  });
  if (!Array.isArray(data?.spotlights)) throw new Error('Steam zwrócił nieprawidłową listę wyróżnionych ofert.');
  return data.spotlights
    .filter(entry => entry.item?.type === 'app' && Number.isInteger(entry.item.id) &&
      (/free weekend|play for free/i.test(entry.title || '') || entry.body === '#label_play_free_until_custom'))
    .map(entry => String(entry.item.id));
}

async function fetchSteamGiveawayCandidates(settings) {
  const { data } = await axios.get(`${STEAM_STORE}/search/results/`, {
    params: { specials: 1, maxprice: 'free', category1: 998, infinite: 1, count: 100, cc: settings.country },
    timeout: 10000
  });
  if (typeof data?.results_html !== 'string') throw new Error('Steam zwrócił nieprawidłową listę darmowych ofert.');
  return [...data.results_html.matchAll(/\bdata-ds-appid="([1-9]\d*)"/g)].map(match => match[1]);
}

function normalizeSteamFreeGame(item, now) {
  if (!item.name) return null;
  const purchaseOptions = [item.self_purchase_option, item.best_purchase_option, ...(item.purchase_options || [])];
  const giveaway = purchaseOptions.find(option => option?.is_free_to_keep &&
    Number(option.free_to_keep_ends) * 1000 > now);
  const weekendStart = Number(item.free_weekend?.start_time) * 1000;
  const weekendEnd = Number(item.free_weekend?.end_time) * 1000;
  if (!giveaway && !(weekendStart <= now && now < weekendEnd)) return null;

  const kind = giveaway ? 'keep' : 'play';
  const endsAt = giveaway ? Number(giveaway.free_to_keep_ends) * 1000 : weekendEnd;
  const promotionId = giveaway ? `${giveaway.packageid || item.appid}:${endsAt}` : weekendStart;
  return {
    dedupeKey: `steam:${kind}:${item.appid}:${promotionId}`,
    source: 'Steam',
    kind,
    title: item.name,
    originalPrice: giveaway?.formatted_original_price,
    discountPercent: giveaway ? 100 : null,
    image: getSteamImage(item),
    url: `${STEAM_STORE}/app/${item.appid}/`,
    steamAppId: String(item.appid),
    endsAt
  };
}

async function fetchSteamFreeGames(settings) {
  const ids = await collectOffers([fetchSteamWeekendCandidates(settings), fetchSteamGiveawayCandidates(settings)]);
  const items = await fetchSteamItems(ids, settings);
  const now = Date.now();
  return [...items.values()].map(item => normalizeSteamFreeGame(item, now)).filter(Boolean);
}

function uniqueOffers(offers) {
  const freeGames = offers.filter(offer => offer.kind !== 'discount');
  const freeAppIds = new Set(freeGames.map(offer => offer.steamAppId).filter(Boolean));
  const freeTitles = new Set(freeGames.map(offer => normalizeTitle(offer.title)));
  const sorted = offers.sort((a, b) => {
    const paidA = a.kind === 'discount';
    const paidB = b.kind === 'discount';
    if (paidA !== paidB) return paidA ? 1 : -1;
    if (!paidA) return a.endsAt - b.endsAt || a.title.localeCompare(b.title, 'pl');
    return b.reviewPercent - a.reviewPercent || b.reviewCount - a.reviewCount ||
      b.discountPercent - a.discountPercent || a.title.localeCompare(b.title, 'pl');
  });
  const seen = new Set();
  return sorted.filter(offer => {
    const paid = offer.kind === 'discount';
    const key = paid ? `discount:${offer.steamAppId}` : offer.dedupeKey;
    if (seen.has(key) || (paid && (freeAppIds.has(offer.steamAppId) ||
      freeTitles.has(normalizeTitle(offer.title))))) return false;
    seen.add(key);
    return true;
  });
}

async function collectOffers(requests) {
  const results = await Promise.allSettled(requests);
  const offers = [];
  const errors = [];

  for (const result of results) {
    if (result.status === 'fulfilled') {
      offers.push(...result.value);
    } else {
      errors.push(result.reason?.message || String(result.reason));
    }
  }

  if (errors.length > 0 && errors.length === results.length) {
    throw new Error(errors.join('; '));
  }

  for (const error of errors) {
    console.warn(`[gameDeals] Czesc ofert nie zostala pobrana: ${error}`);
  }

  return offers;
}

async function fetchGameDeals(settings) {
  return uniqueOffers(await collectOffers([
    fetchCheapSharkDeals(settings),
    fetchEpicFreeGames(settings),
    fetchSteamFreeGames(settings)
  ]));
}

function clipText(text, maxLength) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 3)}...`;
}

function buildOfferMessage(offer) {
  const embed = new EmbedBuilder()
    .setAuthor({ name: offer.source })
    .setTitle(clipText(offer.title, 256))
    .setURL(offer.url);

  let buttonLabel;
  if (offer.kind === 'discount') {
    embed.setColor(0xF1C40F)
      .setDescription(`~~${offer.originalPrice}~~ **${offer.salePrice}** · −${offer.discountPercent}%`)
      .setFooter({ text: `Steam · ${offer.reviewPercent}% pozytywnych · ${offer.reviewCount.toLocaleString('pl-PL')} recenzji · CheapShark` });
    buttonLabel = 'Otwórz ofertę';
  } else {
    const isGiveaway = offer.kind === 'keep';
    const price = isGiveaway && offer.originalPrice ? `~~${offer.originalPrice}~~ ` : '';
    const label = isGiveaway ? 'Za darmo do' : 'Darmowe granie do';
    embed.setColor(isGiveaway ? 0x2ECC71 : 0x3498DB)
      .setDescription(`${price}**${label}** <t:${Math.floor(offer.endsAt / 1000)}:f>`);
    buttonLabel = isGiveaway ? 'Odbierz' : 'Zagraj';
  }

  if (offer.image) {
    embed.setImage(offer.image);
  }

  const button = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(buttonLabel).setURL(offer.url);
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(button)] };
}

async function getAnnouncementChannel(client, channelId) {
  if (!channelId) return null;

  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) return null;
  return channel;
}

function trimSeenOffers(state, maxSeenOffers) {
  const entries = Object.entries(state.seenOffers);
  if (entries.length <= maxSeenOffers) return;

  entries.sort((a, b) => {
    const aDate = Date.parse(a[1]?.seenAt || '') || 0;
    const bDate = Date.parse(b[1]?.seenAt || '') || 0;
    return bDate - aDate;
  });

  state.seenOffers = Object.fromEntries(entries.slice(0, maxSeenOffers));
}

function wasOfferSent(offer, seenOffers) {
  if (seenOffers[offer.dedupeKey]) return true;
  if (!offer.legacyKey) return false;
  const previous = seenOffers[offer.legacyKey];
  const seenAt = Date.parse(previous?.seenAt || '');
  return previous?.discountPercent === 100 && offer.startsAt <= seenAt && seenAt < offer.endsAt;
}

function getPaidPostsToday(state, channelId, date) {
  return state.paidPosts?.date === date ? state.paidPosts.byChannel?.[channelId] || 0 : 0;
}

async function checkGameDeals(client, options = {}) {
  if (isChecking) {
    return {
      status: 'busy',
      found: 0,
      fresh: 0,
      sent: 0
    };
  }

  isChecking = true;

  try {
    let state = readState();
    const settings = getSettings(state);
    const channelId = options.channelId || settings.channelId;

    if (!settings.enabled && !options.force) {
      return {
        status: 'disabled',
        found: 0,
        fresh: 0,
        sent: 0
      };
    }

    const channel = await getAnnouncementChannel(client, channelId);
    if (!channel) {
      return {
        status: 'missing_channel',
        found: 0,
        fresh: 0,
        sent: 0
      };
    }

    const offers = await fetchGameDeals(settings);
    state = readState();
    const freshOffers = offers.filter(offer => !wasOfferSent(offer, state.seenOffers));
    const checkedAt = new Date().toISOString();
    const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: settings.timezone });
    let sent = 0;

    for (const offer of freshOffers) {
      if (sent >= settings.maxPostsPerRun) break;
      if (offer.endsAt && offer.endsAt <= Date.now()) continue;
      const paid = offer.kind === 'discount';
      const today = dayFormat.format(new Date());
      if (paid && getPaidPostsToday(state, channelId, today) >= settings.maxPaidPostsPerDay) continue;
      try {
        await channel.send(buildOfferMessage(offer));
      } catch (error) {
        console.warn(`[gameDeals] Nie wyslano oferty ${offer.title}: ${error.message}`);
        continue;
      }

      sent += 1;
      // Odczyt po wysyłce zachowuje ustawienia zapisane w trakcie zapytania do Discorda.
      state = readState();
      state.seenOffers[offer.dedupeKey] = {
        title: offer.title,
        source: offer.source,
        discountPercent: offer.discountPercent,
        seenAt: checkedAt
      };
      if (paid) {
        const sentToday = getPaidPostsToday(state, channelId, today);
        if (state.paidPosts?.date !== today) state.paidPosts = { date: today, byChannel: {} };
        state.paidPosts.byChannel[channelId] = sentToday + 1;
      }
      trimSeenOffers(state, settings.maxSeenOffers);
      writeState(state);
    }

    state = readState();
    state.lastCheckedAt = checkedAt;
    if (!sent) trimSeenOffers(state, settings.maxSeenOffers);
    writeState(state);

    return {
      status: 'ok',
      found: offers.length,
      fresh: freshOffers.length,
      sent,
      channelId: channel.id
    };
  } finally {
    isChecking = false;
  }
}

function setupGameDeals(client) {
  client.once('clientReady', () => {
    const state = readState();
    const settings = getSettings(state);

    if (!settings.enabled) {
      console.log('[gameDeals] Modul promocji jest wylaczony.');
    }

    if (cron.validate(settings.cron)) {
      cron.schedule(settings.cron, () => {
        checkGameDeals(client).catch(error => console.error('[gameDeals] Blad:', error.message));
      }, {
        timezone: settings.timezone
      });
      console.log(`[gameDeals] Harmonogram: ${settings.cron} (${settings.timezone}).`);
    } else {
      console.warn(`[gameDeals] Nieprawidlowy GAME_DEALS_CRON: ${settings.cron}`);
    }
  });
}

module.exports = {
  setupGameDeals,
  checkGameDeals,
  fetchGameDeals,
  getGameDealsStatus,
  updateGameDealsSettings,
  resetSeenOffers
};
