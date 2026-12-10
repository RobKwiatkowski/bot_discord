const { EmbedBuilder } = require('discord.js');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const puppeteer = require('puppeteer');
const { config } = require('../config');
const { saveTipToWordpress } = require('../tipplyWordpress');

const NAVIGATION_ATTEMPTS = 2;
const NAVIGATION_TIMEOUT_MS = 60 * 1000;
const INITIAL_RETRY_MS = 15 * 1000;
const MAX_RETRY_MS = 5 * 60 * 1000;
const STREAM_IDLE_MS = 2 * 60 * 1000;

function safeError(error) {
  return String(error?.message ?? error).replace(/(?:https?|wss?):\/\/\S+/gi, '[adres]');
}

function extractBalancedJson(text, openingIndex) {
  const opening = text[openingIndex];
  const closing = opening === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = openingIndex; index < text.length; index += 1) {
    const character = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === opening) {
      depth += 1;
    } else if (character === closing) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(openingIndex, index + 1);
      }
    }
  }

  return null;
}

function parseTipplyPayload(payload) {
  if (typeof payload !== 'string' || !payload.includes('"alert"')) {
    return null;
  }

  // Tipply zwykle wysyla zdarzenie Socket.IO w formacie:
  // 42["alert", { ...dane wplaty... }].
  const arrayIndex = payload.indexOf('[');
  if (arrayIndex >= 0) {
    const json = extractBalancedJson(payload, arrayIndex);
    if (json) {
      try {
        const event = JSON.parse(json);
        if (Array.isArray(event) && event[0] === 'alert' && event[1]) {
          return event[1];
        }
      } catch {
        // Nie kazda ramka z nawiasem kwadratowym jest zdarzeniem Socket.IO.
      }
    }
  }

  // Zgodnosc ze starszym formatem ramek uzywanym przez poprzednia wersje.
  const objectIndex = payload.indexOf('{');
  if (objectIndex < 0) return null;

  const json = extractBalancedJson(payload, objectIndex);
  if (!json) return null;

  try {
    const event = JSON.parse(json);
    if (event.alert && typeof event.alert === 'object') return event.alert;
    return event;
  } catch {
    return null;
  }
}

function parseTipplyEvent(eventName, data) {
  if (eventName !== 'alert') return null;
  try {
    const tip = JSON.parse(data);
    if (!tip || typeof tip !== 'object' || Array.isArray(tip)) return null;
    return tip.alert && typeof tip.alert === 'object' ? tip.alert : tip;
  } catch {
    return null;
  }
}

function tipId(tip) {
  const id = tip.id || tip.paymentId || tip.payment_id || tip.transactionId;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
}

function textOrFallback(value, fallback, maxLength) {
  const text = String(value ?? '').trim() || fallback;
  return text.slice(0, maxLength);
}

async function publishTip(client, tip, id, amountInCents) {
  const amountValue = amountInCents / 100;
  const amount = amountValue.toLocaleString('pl-PL', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  const nickname = textOrFallback(tip.nickname, 'Anonim', 1024);
  const message = textOrFallback(tip.message, 'Brak wiadomości', 1024);

  let color = '#2ecc71';
  if (amountValue >= 100) color = '#f1c40f';
  else if (amountValue >= 50) color = '#9b59b6';
  else if (amountValue >= 10) color = '#3498db';

  const channel = await client.channels.fetch(config.tipply.channelId);
  if (!channel || !channel.isTextBased()) {
    throw new Error(`Nie znaleziono tekstowego kanalu ${config.tipply.channelId}.`);
  }

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle('💰 Nowa wpłata!')
    .addFields(
      { name: '👤 Wspierający', value: nickname, inline: true },
      { name: '💵 Kwota', value: `${amount} PLN`, inline: true },
      { name: '💬 Wiadomość', value: message }
    )
    .setFooter({
      text: 'Ty też możesz zostać naszym sponsorem! | tipply.pl/@polishpubglegion'
    })
    .setTimestamp();

  const options = { embeds: [embed], allowedMentions: { parse: [] } };
  if (id) {
    options.nonce = 'tip:' + createHash('sha256').update(id).digest('hex').slice(0, 21);
    options.enforceNonce = true;
  }
  await channel.send(options);
  console.log('[tipply] Opublikowano wpłatę.');

  if (!config.wordpress.tipEndpoint) return;

  try {
    await saveTipToWordpress({
      nickname,
      amount: amountValue,
      message: tip.message || '',
      externalId: id,
      donatedAt: tip.createdAt || tip.created_at || tip.date || ''
    });
  } catch (error) {
    console.warn(`[tipply] Nie udało się zapisać wpłaty w WordPress: ${safeError(error)}`);
  }
}

async function openWidget(page) {
  for (let attempt = 1; attempt <= NAVIGATION_ATTEMPTS; attempt += 1) {
    try {
      const response = await page.goto(config.tipply.widgetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: NAVIGATION_TIMEOUT_MS
      });
      if (!response?.ok()) throw new Error(`Widget Tipply zwrócił HTTP ${response?.status() ?? 'bez odpowiedzi'}.`);
      console.log('[tipply] Widget zaladowany.');
      return;
    } catch (error) {
      if (attempt === NAVIGATION_ATTEMPTS) throw error;
      console.warn(`[tipply] Nie udalo sie zaladowac widgetu (proba ${attempt}), ponawiam.`);
    }
  }
}

async function startTipplyListener(receiveTip) {
  const launchOptions = {
    headless: true,
    pipe: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu'
    ],
    timeout: NAVIGATION_TIMEOUT_MS
  };

  if (config.tipply.browserExecutablePath) {
    launchOptions.executablePath = config.tipply.browserExecutablePath;
  }

  const browser = await puppeteer.launch(launchOptions);
  let watchdog;
  try {
    const page = await browser.newPage();
    let lastActivity = Date.now();
    const disconnected = new Promise((resolve) => {
      browser.once('disconnected', () => resolve('Przeglądarka została rozłączona.'));
      page.once('close', () => resolve('Strona widżetu została zamknięta.'));
      page.once('error', () => resolve('Strona widżetu przestała działać.'));
      watchdog = setInterval(() => {
        if (Date.now() - lastActivity >= STREAM_IDLE_MS) resolve('Strumień Tipply przestał odpowiadać.');
      }, 15000);
      watchdog.unref();
    });

    const cdp = await page.createCDPSession();
    const streams = new Set();
    cdp.on('Network.responseReceived', ({ type, requestId, response }) => {
      if (type !== 'EventSource' || response.status !== 200 || !response.url.startsWith('https://events.tipply.pl/')) return;
      streams.add(requestId);
      lastActivity = Date.now();
      console.log('[tipply] Połączono ze strumieniem SSE.');
    });
    const closeStream = ({ requestId }) => streams.delete(requestId);
    cdp.on('Network.loadingFinished', closeStream);
    cdp.on('Network.loadingFailed', closeStream);
    cdp.on('Network.eventSourceMessageReceived', ({ requestId, eventName, data }) => {
      if (!streams.has(requestId)) return;
      lastActivity = Date.now();
      receiveTip(parseTipplyEvent(eventName, data));
    });
    cdp.on('Network.webSocketFrameReceived', ({ response }) => {
      lastActivity = Date.now();
      receiveTip(parseTipplyPayload(response.payloadData));
    });
    await cdp.send('Network.enable');

    await openWidget(page);
    console.log('[tipply] Listener uruchomiony.');
    return await disconnected;
  } finally {
    clearInterval(watchdog);
    await browser.close().catch(() => {});
  }
}

async function keepTipplyListenerRunning(client) {
  const pending = new Set();
  const sent = new Set();
  function receiveTip(tip) {
    if (!tip) return;
    const amount = Number(tip.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) return;
    const id = tipId(tip);
    if (id && (pending.has(id) || sent.has(id))) return;
    if (id) pending.add(id);
    publishTip(client, tip, id, amount).then(() => {
      if (!id) return;
      sent.add(id);
      if (sent.size > 2000) sent.delete(sent.values().next().value);
    }).catch(error => {
      console.error('[tipply] Błąd obsługi wpłaty:', safeError(error));
    }).finally(() => pending.delete(id));
  }

  let retryMs = INITIAL_RETRY_MS;
  for (;;) {
    const started = Date.now();
    try {
      console.warn('[tipply]', await startTipplyListener(receiveTip));
    } catch (error) {
      console.error('[tipply] Błąd nasłuchu:', safeError(error));
    }

    if (Date.now() - started >= MAX_RETRY_MS) retryMs = INITIAL_RETRY_MS;
    console.warn(`[tipply] Ponowię nasłuch za ${retryMs / 1000} s.`);
    await delay(retryMs, undefined, { ref: false });
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  }
}

function setupTipply(client) {
  if (!config.tipply.widgetUrl) {
    console.warn('[tipply] Pomijam integracje: brak TIPPLY_WIDGET_URL w ENV.');
    return;
  }

  if (!config.tipply.channelId) {
    console.warn('[tipply] Pomijam integracje: brak TIPPLY_CHANNEL_ID w ENV.');
    return;
  }

  client.once('clientReady', () => {
    keepTipplyListenerRunning(client).catch(error => {
      console.error('[tipply] Przerwano nadzorowanie nasłuchu:', safeError(error));
    });
  });
}

module.exports = {
  setupTipply,
  parseTipplyPayload,
  parseTipplyEvent
};
