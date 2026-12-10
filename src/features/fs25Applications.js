const { config } = require('../config');

const publicEndpoint = 'https://polishpubglegion.pl/wp-json/ppl-fs25/v1/sentinel-notifications';
const applicationsChannelId = '1574357191056433262';
const maintenanceChannelId = '1574357342093312040';
const message = '⚠️ Ktoś chce dołączyć do gospodarstwa, Opiekunie sprawdź zgłoszenia na stronie';

function queueEndpoint(wordpress) {
  if (!wordpress.discordStatsToken || !wordpress.discordStatsEndpoint) return publicEndpoint;

  const statsUrl = new URL(wordpress.discordStatsEndpoint);
  const statsPath = '/legion/v1/discord-stats';
  const path = statsUrl.pathname.replace(/\/$/, '');
  if (!['http:', 'https:'].includes(statsUrl.protocol) || statsUrl.username || statsUrl.password ||
      !path.endsWith('/wp-json' + statsPath)) {
    throw new Error('Nieprawidłowy adres WP_DISCORD_STATS_ENDPOINT dla kolejki FS25.');
  }
  const apiPath = path.slice(0, -statsPath.length);
  return new URL(apiPath + '/ppl-fs25/v1/sentinel-notifications', statsUrl.origin).href;
}

function createFs25Poller(client, wordpress, request = fetch) {
  const endpoint = queueEndpoint(wordpress);
  const wordpressHost = new URL(endpoint).host;
  const authorization = wordpress.discordStatsToken
    ? 'Bearer ' + wordpress.discordStatsToken
    : 'Basic ' + Buffer.from(wordpress.user + ':' + wordpress.appPassword).toString('base64');
  const headers = {
    Accept: 'application/json',
    Authorization: authorization
  };
  let running = false;
  let sentWithoutAcknowledgment = null;
  let maintenanceAwaitingAck = null;

  async function readWordPress(url, method) {
    let response;
    try {
      response = await request(url, {
        method,
        headers,
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8000)
      });
    } catch (error) {
      const reason = error.cause?.code || error.message;
      throw new Error(`Połączenie z WordPressem FS25 (${method} ${wordpressHost}): ${reason}`);
    }
    if (!response.ok) throw new Error(`WordPress FS25 (${method} ${wordpressHost}) zwrócił HTTP ${response.status}`);
    return response.json();
  }

  async function acknowledge(id) {
    const result = await readWordPress(endpoint + '/' + id + '/ack', 'POST');
    if (result?.acknowledged !== true) throw new Error('WordPress nie potwierdził odbioru powiadomienia.');
  }

  async function fetchChannel(id) {
    const channel = await client.channels.fetch(id);
    if (channel?.id !== id || typeof channel.send !== 'function') {
      throw new Error(`Kanał powiadomień FS25 (${id}) jest niedostępny.`);
    }
    return channel;
  }

  return async function poll() {
    if (running) return;
    running = true;
    try {
      const result = await readWordPress(endpoint, 'GET');
      if (!Array.isArray(result?.ids) || result.ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error('WordPress zwrócił nieprawidłową kolejkę powiadomień.');
      }
      const ids = new Set(result.ids);
      const notice = result.maintenance;
      if (notice != null && (!/^[a-f0-9]{16}$/.test(notice.id) || typeof notice.title !== 'string' ||
          typeof notice.message !== 'string' || typeof notice.until !== 'string')) {
        throw new Error('WordPress zwrócił nieprawidłowy komunikat konserwacji FS25.');
      }
      if (sentWithoutAcknowledgment !== null) {
        if (ids.has(sentWithoutAcknowledgment)) {
          await acknowledge(sentWithoutAcknowledgment);
          ids.delete(sentWithoutAcknowledgment);
        }
        sentWithoutAcknowledgment = null;
      }
      if (ids.size) {
        const channel = await fetchChannel(applicationsChannelId);
        for (const id of ids) {
          await channel.send({
            content: message,
            allowedMentions: { parse: [] },
            nonce: 'pfs25:' + id,
            enforceNonce: true
          });
          sentWithoutAcknowledgment = id;
          await acknowledge(id);
          sentWithoutAcknowledgment = null;
        }
      }
      if (notice) {
        if (maintenanceAwaitingAck !== notice.id) {
          const channel = await fetchChannel(maintenanceChannelId);
          const end = notice.until ? '\n\nPlanowane zakończenie ' + notice.until : '';
          await channel.send({
            embeds: [{
              title: notice.title,
              description: notice.message + end,
              url: 'https://polishpubglegion.pl/farming-simulator-25/',
              color: 0xffc37a
            }],
            allowedMentions: { parse: [] },
            nonce: 'pfs25m:' + notice.id,
            enforceNonce: true
          });
          maintenanceAwaitingAck = notice.id;
        }
        const ack = new URL('sentinel-maintenance/' + notice.id + '/ack', endpoint);
        const result = await readWordPress(ack.href, 'POST');
        if (result?.acknowledged !== true) throw new Error('WordPress nie potwierdził komunikatu konserwacji.');
        maintenanceAwaitingAck = null;
      }
    } finally {
      running = false;
    }
  };
}

function setupFs25Applications(client) {
  if (!config.wordpress.discordStatsToken && (!config.wordpress.user || !config.wordpress.appPassword)) {
    console.warn('[fs25Applications] Ustaw WP_DISCORD_STATS_TOKEN lub WP_USER i WP_APP_PASSWORD.');
    return;
  }
  let poll;
  try {
    poll = createFs25Poller(client, config.wordpress);
  } catch (error) {
    console.warn('[fs25Applications]', error.message);
    return;
  }
  client.once('clientReady', () => {
    const run = () => poll().catch(error => {
      console.warn('[fs25Applications]', error.message);
    });
    run();
    setInterval(run, 30000).unref();
  });
}

module.exports = { setupFs25Applications, createFs25Poller };
