const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');
const { spawn } = require('child_process');
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel
} = require('@discordjs/voice');
const { constants: ytdlpConstants } = require('youtube-dl-exec');
const spotifyUrlInfo = require('spotify-url-info');
const { config } = require('../config');
const { readJson, writeJson } = require('../jsonStore');

const spotify = spotifyUrlInfo(globalThis.fetch);

const BUTTONS = {
  search: 'music_search',
  pause: 'music_pause',
  resume: 'music_resume',
  next: 'music_next',
  stop: 'music_stop',
  queue: 'music_queue',
  leave: 'music_leave'
};
const SEARCH_MODAL_ID = 'music_search_modal';
const SEARCH_INPUT_ID = 'music_query';
const SEARCH_SELECT_PREFIX = 'music_search_select:';
const EPHEMERAL_FLAGS = 64;
const SPOTIFY_TRACK_LIMIT = 25;
const YTDLP_HEADERS = [
  'referer:youtube.com',
  'user-agent:Mozilla/5.0'
];
const YTDLP_AUDIO_FORMAT = 'bestaudio[ext=webm][acodec=opus]/bestaudio/best';
const VOICE_READY_TIMEOUT_MS = 20 * 1000;
const VOICE_CONNECT_ATTEMPTS = 2;
const PLAYBACK_VOLUME = 0.1;
const EMPTY_CHANNEL_DELAY_MS = 10_000;
const SEARCH_RESULT_LIFETIME_MS = 15 * 60 * 1000;

const guildPlayers = new Map();
const searchMenus = new Map();

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function clipText(text, maxLength) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 3)}...`;
}

function readState() {
  const state = readJson(config.files.music, {
    settings: {},
    panels: {}
  });

  return {
    settings: state.settings && typeof state.settings === 'object' ? state.settings : {},
    panels: state.panels && typeof state.panels === 'object' ? state.panels : {}
  };
}

function writeState(state) {
  writeJson(config.files.music, state);
}

function getSettings(state = readState()) {
  return {
    textChannelId: state.settings.textChannelId || config.music.textChannelId,
    voiceChannelId: state.settings.voiceMode === 'fixed'
      ? state.settings.voiceChannelId || config.music.voiceChannelId
      : null,
    maxQueueSize: clampNumber(
      state.settings.maxQueueSize,
      1,
      200,
      config.music.maxQueueSize
    ),
    searchLimit: clampNumber(
      state.settings.searchLimit,
      1,
      10,
      config.music.searchLimit
    ),
    idleDisconnectMs: clampNumber(
      state.settings.idleDisconnectMs,
      30 * 1000,
      60 * 60 * 1000,
      config.music.idleDisconnectMs
    )
  };
}

function updateMusicSettings(updates) {
  const state = readState();
  state.settings = {
    ...state.settings,
    ...updates
  };
  writeState(state);
  return getSettings(state);
}

function rememberPanel(guildId, channelId, messageId) {
  const state = readState();
  state.panels[guildId] = { channelId, messageId };
  writeState(state);
}

function getPanelRef(guildId) {
  return readState().panels[guildId] || null;
}

function isSpotifyUrl(input) {
  return /(^spotify:|open\.spotify\.com|play\.spotify\.com)/i.test(input);
}

function isYouTubePlaylistUrl(input) {
  return /(?:youtube\.com|youtu\.be).*?[?&]list=/i.test(input);
}

function isUrl(input) {
  try {
    const parsed = new URL(input);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

function getYtDlpPath() {
  return ytdlpConstants?.YOUTUBE_DL_PATH || 'yt-dlp';
}

function getYtDlpHeaderArgs() {
  return YTDLP_HEADERS.flatMap(header => ['--add-header', header]);
}

function runYtDlpJson(target, options = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      ...getYtDlpHeaderArgs(),
      target
    ];

    if (options.noPlaylist !== false) {
      args.splice(2, 0, '--no-playlist');
    }

    if (options.flatPlaylist) {
      args.splice(2, 0, '--flat-playlist');
    }

    const subprocess = spawn(getYtDlpPath(), args, {
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';

    subprocess.stdout.on('data', chunk => {
      stdout += String(chunk);
    });

    subprocess.stderr.on('data', chunk => {
      stderr += String(chunk);
    });

    subprocess.on('error', reject);
    subprocess.on('close', code => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `yt-dlp zakonczyl sie kodem ${code}`));
        return;
      }

      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`Nie udalo sie odczytac odpowiedzi yt-dlp: ${error.message}`));
      }
    });
  });
}

function spawnYtDlpAudio(url) {
  return spawn(getYtDlpPath(), [
    '--output',
    '-',
    '--format',
    YTDLP_AUDIO_FORMAT,
    '--no-playlist',
    '--no-warnings',
    '--quiet',
    ...getYtDlpHeaderArgs(),
    url
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
}

function formatDuration(seconds) {
  const parsed = Number(seconds);
  if (!Number.isFinite(parsed) || parsed <= 0) return 'na zywo / brak czasu';

  const hours = Math.floor(parsed / 3600);
  const minutes = Math.floor((parsed % 3600) / 60);
  const secs = Math.floor(parsed % 60);
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function getErrorMessage(error) {
  return error?.message || String(error);
}

function parseDurationFormatted(value) {
  if (!value || typeof value !== 'string') return null;
  const parts = value.split(':').map(part => Number(part));
  if (parts.some(part => !Number.isFinite(part))) return null;

  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

function getBestThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return null;
  const sorted = [...thumbnails].sort((a, b) => {
    const aSize = Number(a.width || 0) * Number(a.height || 0);
    const bSize = Number(b.width || 0) * Number(b.height || 0);
    return bSize - aSize;
  });
  return sorted[0]?.url || null;
}

function normalizeYtDlpEntry(entry, requestedBy, source = 'youtube') {
  if (!entry?.title) return null;
  const url = entry.webpage_url || entry.url || entry.original_url;
  if (!url) return null;

  return {
    title: entry.title,
    url,
    durationSeconds: Number(entry.duration) || parseDurationFormatted(entry.duration_string),
    durationText: entry.duration_string || formatDuration(Number(entry.duration)),
    thumbnail: entry.thumbnail || getBestThumbnail(entry.thumbnails),
    channelName: entry.uploader || entry.channel || entry.extractor_key || 'YouTube',
    requestedBy: requestedBy?.id || null,
    requestedByTag: requestedBy?.tag || requestedBy?.username || null,
    source,
    originalQuery: null
  };
}

async function buildTrackFromMediaUrl(url, requestedBy, source = 'url') {
  const details = await runYtDlpJson(url);

  return {
    title: details.title || url,
    url: details.webpage_url || details.original_url || url,
    durationSeconds: Number(details.duration) || null,
    durationText: formatDuration(Number(details.duration)),
    thumbnail: details.thumbnail || getBestThumbnail(details.thumbnails),
    channelName: details.uploader || details.channel || details.extractor_key || 'Media',
    requestedBy: requestedBy?.id || null,
    requestedByTag: requestedBy?.tag || requestedBy?.username || null,
    source,
    originalQuery: null
  };
}

async function searchYouTube(query, limit = getSettings().searchLimit) {
  const searchTarget = `ytsearch${limit}:${query}`;
  const result = await runYtDlpJson(searchTarget, {
    noPlaylist: false
  });
  const entries = Array.isArray(result.entries) ? result.entries : [];

  return entries
    .map(entry => normalizeYtDlpEntry(entry, null))
    .filter(Boolean)
    .slice(0, limit);
}

async function searchOneTrack(query, requestedBy, source = 'search') {
  const results = await searchYouTube(query, 1);
  const track = results[0] ? { ...results[0], requestedBy: requestedBy?.id || null, requestedByTag: requestedBy?.tag || requestedBy?.username || null, source } : null;
  if (!track) throw new Error(`Nie znaleziono utworu: ${query}`);
  track.originalQuery = query;
  return track;
}

function spotifyTrackToQuery(item) {
  if (!item) return null;

  if (typeof item.track === 'string') {
    return [item.artist, item.track].filter(Boolean).join(' ');
  }

  const track = item.track && typeof item.track === 'object' ? item.track : item;
  const title = track.name || track.title || item.title || item.track;
  const artists = Array.isArray(track.artists)
    ? track.artists.map(artist => artist.name).filter(Boolean).join(' ')
    : item.artist || track.artist || item.subtitle;

  const query = [artists, title].filter(Boolean).join(' ');
  return query || null;
}

function isSpotifyTrack(input) {
  return isSpotifyUrl(input) && (/\/track\//i.test(input) || /^spotify:track:/i.test(input));
}

async function getSpotifyQuery(input) {
  const preview = await spotify.getPreview(input, {
    headers: { 'user-agent': 'googlebot' }
  });
  const query = spotifyTrackToQuery(preview);
  if (!query) throw new Error('Nie udało się odczytać metadanych Spotify.');
  return query;
}

async function resolveSpotifyTracks(input, requestedBy, remainingSlots) {
  const tracks = await spotify.getTracks(input, {
    headers: { 'user-agent': 'googlebot' }
  });
  const limit = Math.min(remainingSlots, SPOTIFY_TRACK_LIMIT);
  const items = Array.isArray(tracks) ? tracks : [];
  const queries = items
    .map(spotifyTrackToQuery)
    .filter(Boolean)
    .slice(0, limit);

  if (queries.length === 0) {
    queries.push(await getSpotifyQuery(input));
  }

  const resolved = [];
  for (const query of queries) {
    try {
      resolved.push(await searchOneTrack(query, requestedBy, 'spotify'));
    } catch (error) {
      console.warn(`[music] Pomijam Spotify track "${query}": ${error.message}`);
    }
  }

  if (resolved.length === 0) {
    throw new Error('Nie udalo sie dopasowac utworow Spotify do YouTube.');
  }

  return { tracks: resolved, skipped: Math.max(items.length, queries.length) - resolved.length };
}

async function resolveYouTubePlaylist(input, requestedBy, remainingSlots) {
  const playlist = await runYtDlpJson(input, {
    flatPlaylist: true,
    noPlaylist: false
  });
  const list = Array.isArray(playlist.entries) ? playlist.entries : [];

  const tracks = list
    .map(entry => normalizeYtDlpEntry(entry, requestedBy, 'youtube_playlist'))
    .filter(Boolean)
    .slice(0, remainingSlots);

  if (tracks.length === 0) {
    throw new Error('Playlista YouTube nie zawiera odczytywalnych filmow.');
  }

  return { tracks, skipped: list.length - tracks.length };
}

async function resolveInputToTracks(input, requestedBy, remainingSlots) {
  if (isSpotifyUrl(input)) {
    return resolveSpotifyTracks(input, requestedBy, remainingSlots);
  }

  if (isYouTubePlaylistUrl(input)) {
    return resolveYouTubePlaylist(input, requestedBy, remainingSlots);
  }

  if (isUrl(input)) {
    return { tracks: [await buildTrackFromMediaUrl(input, requestedBy)] };
  }

  return { tracks: [await searchOneTrack(input, requestedBy)] };
}

function getStatusLabel(status) {
  switch (status) {
    case AudioPlayerStatus.Playing:
      return 'Odtwarzanie';
    case AudioPlayerStatus.Paused:
      return 'Pauza';
    case AudioPlayerStatus.Buffering:
      return 'Buforowanie';
    case AudioPlayerStatus.AutoPaused:
      return 'Auto-pauza';
    default:
      return 'Bezczynny';
  }
}

class GuildMusicPlayer {
  constructor(client, guildId) {
    this.client = client;
    this.guildId = guildId;
    this.queue = [];
    this.current = null;
    this.currentProcess = null;
    this.connection = null;
    this.voiceChannelId = null;
    this.connecting = null;
    this.connectController = null;
    this.idleTimer = null;
    this.emptyChannelTimer = null;
    this.panelUpdate = Promise.resolve();
    this.player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause
      }
    });

    this.player.on(AudioPlayerStatus.Idle, () => {
      if (this.current) {
        this.current = null;
        this.playNext();
      }
    });

    this.player.on('error', error => {
      console.error('[music] Blad odtwarzacza:', error.message);
    });

    this.player.on(AudioPlayerStatus.Playing, () => {
      void updatePanel(this.client, this.guildId);
    });
  }

  get settings() {
    return getSettings();
  }

  get isPlaying() {
    return this.player.state.status === AudioPlayerStatus.Playing;
  }

  get isPaused() {
    return this.player.state.status === AudioPlayerStatus.Paused;
  }

  get remainingSlots() {
    return Math.max(0, this.settings.maxQueueSize - this.queue.length - Number(Boolean(this.current)));
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  killCurrentProcess() {
    const subprocess = this.currentProcess;
    this.currentProcess = null;
    if (!subprocess) return;

    try {
      if (typeof subprocess.kill === 'function' && !subprocess.killed) {
        subprocess.kill('SIGKILL');
      } else if (typeof subprocess.cancel === 'function') {
        subprocess.cancel();
      }
    } catch {
      // The process may already be gone after a natural track ending.
    }
  }

  destroyVoiceConnection() {
    const connection = this.connection;
    this.connection = null;
    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
      connection.destroy();
    }
  }

  createVoiceConnection(voiceChannel) {
    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      debug: config.music.voiceDebug,
      selfDeaf: true
    });

    connection.on('stateChange', (oldState, newState) => {
      console.log(
        `[music] Voice state ${oldState.status} -> ${newState.status} ` +
        `guild=${this.guildId} channel=${voiceChannel.id}`
      );
    });

    connection.on('error', error => {
      console.error(`[music] Voice connection error guild=${this.guildId}:`, error);
    });

    if (config.music.voiceDebug) {
      connection.on('debug', message => {
        console.log(`[music] Voice debug guild=${this.guildId} channel=${voiceChannel.id}: ${message}`);
      });
    }

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (this.connecting) return;

      try {
        await entersState(connection, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT_MS);
      } catch {
        if (this.connection === connection && !this.connecting) {
          this.destroy();
        }
      }
    });

    this.connection = connection;
    connection.subscribe(this.player);
    return connection;
  }

  assertChannelAvailable(channelId) {
    if (this.voiceChannelId && this.voiceChannelId !== channelId &&
        (this.current || this.queue.length > 0 || this.connecting)) {
      throw new Error(`Muzyka jest już w użyciu na kanale <#${this.voiceChannelId}>.`);
    }
  }

  async connectWithRetry(voiceChannel, signal) {
    for (let attempt = 1; attempt <= VOICE_CONNECT_ATTEMPTS; attempt++) {
      signal.throwIfAborted();

      try {
        const connection = this.connection || this.createVoiceConnection(voiceChannel);
        const timeout = AbortSignal.timeout(VOICE_READY_TIMEOUT_MS);
        await entersState(connection, VoiceConnectionStatus.Ready, AbortSignal.any([signal, timeout]));
        signal.throwIfAborted();
        return connection;
      } catch (error) {
        signal.throwIfAborted();
        const status = this.connection?.state?.status || 'unknown';
        console.warn(
          `[music] Voice Ready timeout attempt=${attempt}/${VOICE_CONNECT_ATTEMPTS} ` +
          `guild=${this.guildId} channel=${voiceChannel.id} status=${status}: ${getErrorMessage(error)}`
        );
        this.destroyVoiceConnection();
      }
    }

    throw new Error(
      'Bot nie uzyskał połączenia głosowego. Sprawdź uprawnienia Połącz/Mów i dostęp do Discord Voice.'
    );
  }

  async connect(voiceChannel) {
    this.assertChannelAvailable(voiceChannel.id);
    if (this.voiceChannelId && this.voiceChannelId !== voiceChannel.id) this.destroy();
    if (this.connecting) return this.connecting;
    if (this.connection?.state.status === VoiceConnectionStatus.Ready) return this.connection;

    this.clearIdleTimer();
    this.voiceChannelId = voiceChannel.id;
    const controller = new AbortController();
    this.connectController = controller;
    this.connecting = this.connectWithRetry(voiceChannel, controller.signal).catch(error => {
      if (controller.signal.aborted) throw new Error('Sesja muzyki została zakończona.');
      this.destroy();
      throw error;
    }).finally(() => {
      if (this.connectController === controller) {
        this.connecting = null;
        this.connectController = null;
      }
    });
    this.watchVoiceChannel(voiceChannel);
    return this.connecting;
  }

  async enqueue(tracks, interaction, requestedChannelId) {
    assertTextChannelAllowed(interaction);
    const voiceChannel = getTargetVoiceChannel(interaction);
    if (voiceChannel.id !== requestedChannelId) {
      throw new Error('Kanał głosowy zmienił się podczas wyszukiwania. Ponów próbę.');
    }
    if (!this.remainingSlots) throw new Error('Kolejka jest pełna.');
    const connection = await this.connect(voiceChannel);
    if (connection !== this.connection || this.voiceChannelId !== voiceChannel.id) {
      throw new Error('Sesja muzyki zmieniła kanał lub została zakończona.');
    }

    // A search or connection attempt can finish after the user moves or the queue fills.
    if (!this.current && this.queue.length === 0) this.scheduleIdleDisconnect();
    assertTextChannelAllowed(interaction);
    if (getTargetVoiceChannel(interaction).id !== voiceChannel.id) {
      throw new Error('Kanał głosowy zmienił się podczas łączenia. Ponów próbę.');
    }
    const addedTracks = tracks.slice(0, this.remainingSlots);
    if (!addedTracks.length) throw new Error('Kolejka jest pełna.');

    this.clearIdleTimer();
    this.queue.push(...addedTracks);
    if (!this.current && this.player.state.status === AudioPlayerStatus.Idle) this.playNext();
    else void updatePanel(this.client, this.guildId);
    return addedTracks;
  }

  playNext() {
    this.clearIdleTimer();
    this.killCurrentProcess();

    while (this.queue.length > 0) {
      const nextTrack = this.queue.shift();
      this.current = nextTrack;
      try {
        this.startTrack(nextTrack);
        void updatePanel(this.client, this.guildId);
        return;
      } catch (error) {
        console.error(`[music] Nie udalo sie odtworzyc "${nextTrack.title}":`, error.message);
        this.killCurrentProcess();
      }
    }

    this.current = null;
    this.scheduleIdleDisconnect();
    void updatePanel(this.client, this.guildId);
  }

  startTrack(track) {
    const subprocess = spawnYtDlpAudio(track.url);
    this.currentProcess = subprocess;

    const fail = message => {
      if (this.currentProcess !== subprocess) return;
      console.warn(`[music] ${message}`);
      this.player.stop(true);
    };

    subprocess.on('error', error => fail(`Nie udalo sie uruchomic yt-dlp: ${error.message}`));
    subprocess.on('close', code => {
      if (code !== 0) fail(`yt-dlp zakonczyl sie kodem ${code}.`);
    });
    subprocess.stderr?.on('data', chunk => {
      const message = String(chunk).trim();
      if (message) console.warn(`[music] yt-dlp: ${message}`);
    });

    const resource = createAudioResource(subprocess.stdout, {
      inputType: StreamType.Arbitrary,
      inlineVolume: true,
      metadata: track
    });
    resource.volume.setVolume(PLAYBACK_VOLUME);
    this.player.play(resource);
  }

  pause() {
    return this.player.pause();
  }

  resume() {
    return this.player.unpause();
  }

  skip() {
    if (!this.current) return false;
    this.killCurrentProcess();
    return this.player.stop(true);
  }

  stop() {
    if (this.connecting) {
      this.destroy();
      return;
    }
    this.queue = [];
    this.current = null;
    this.killCurrentProcess();
    this.player.stop(true);
    this.scheduleIdleDisconnect(true);
  }

  destroy() {
    this.clearIdleTimer();
    this.clearEmptyChannelTimer();
    this.connectController?.abort();
    this.connectController = null;
    this.connecting = null;
    this.killCurrentProcess();
    this.queue = [];
    this.current = null;
    this.voiceChannelId = null;
    this.player.stop(true);
    this.destroyVoiceConnection();
    void updatePanel(this.client, this.guildId);
  }

  clearEmptyChannelTimer() {
    clearTimeout(this.emptyChannelTimer);
    this.emptyChannelTimer = null;
  }

  watchVoiceChannel(channel) {
    if (channel?.id !== this.voiceChannelId) return;
    if (channel.members.some(member => !member.user.bot)) {
      this.clearEmptyChannelTimer();
    } else if (!this.emptyChannelTimer) {
      this.emptyChannelTimer = setTimeout(() => {
        this.emptyChannelTimer = null;
        const currentChannel = channel.guild.channels.cache.get(channel.id);
        if (this.voiceChannelId === channel.id && !currentChannel?.members.some(member => !member.user.bot)) {
          this.destroy();
        }
      }, EMPTY_CHANNEL_DELAY_MS);
      this.emptyChannelTimer.unref();
    }
  }

  scheduleIdleDisconnect(force = false) {
    this.clearIdleTimer();
    const delay = force ? 1000 : this.settings.idleDisconnectMs;

    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.current && this.queue.length === 0) {
        this.destroy();
      }
    }, delay);
    this.idleTimer.unref();
  }
}

function getGuildPlayer(client, guildId) {
  if (!guildPlayers.has(guildId)) {
    guildPlayers.set(guildId, new GuildMusicPlayer(client, guildId));
  }
  return guildPlayers.get(guildId);
}

function assertGuildInteraction(interaction) {
  if (!interaction.guildId || !interaction.guild) {
    throw new Error('Muzyka dziala tylko na serwerze Discord.');
  }
}

function assertTextChannelAllowed(interaction) {
  const settings = getSettings();
  const memberVoiceChannelId = interaction.member?.voice?.channel?.id;
  if (settings.textChannelId && interaction.channelId !== settings.textChannelId &&
      interaction.channelId !== memberVoiceChannelId) {
    throw new Error(`Użyj czatu swojego kanału głosowego albo kanału <#${settings.textChannelId}>.`);
  }
}

function isRankedVoiceChannel(channel) {
  return /(?:^|[^\p{L}\p{N}])(?:ranked|rywalizacja)(?=$|[^\p{L}\p{N}])/iu.test(channel?.name || '');
}

function assertMusicVoiceAllowed(channel) {
  if (isRankedVoiceChannel(channel)) throw new Error('Muzyka jest wyłączona na kanałach Ranked.');
}

function getTargetVoiceChannel(interaction) {
  assertGuildInteraction(interaction);
  const voiceChannel = interaction.member?.voice?.channel;
  assertMusicVoiceAllowed(voiceChannel);

  const fixedChannelId = getSettings().voiceChannelId;
  if (fixedChannelId && voiceChannel?.id !== fixedChannelId) {
    throw new Error(`Wejdź na kanał głosowy <#${fixedChannelId}>, aby dodać muzykę.`);
  }
  if (!voiceChannel) throw new Error('Wejdź najpierw na kanał głosowy.');

  const player = getGuildPlayer(interaction.client, interaction.guildId);
  const alreadyConnected = player.voiceChannelId === voiceChannel.id && player.connection;
  if ((!alreadyConnected && voiceChannel.joinable === false) || voiceChannel.speakable === false) {
    throw new Error('Bot nie może wejść na ten kanał lub nie ma uprawnienia Mów.');
  }

  return voiceChannel;
}

async function controlPlayback(interaction, action) {
  assertGuildInteraction(interaction);
  assertTextChannelAllowed(interaction);
  const player = getGuildPlayer(interaction.client, interaction.guildId);
  if (!player.voiceChannelId) throw new Error('Bot nie ma aktywnej sesji muzyki.');
  if (interaction.member?.voice?.channel?.id !== player.voiceChannelId) {
    throw new Error(`Dołącz do bota na <#${player.voiceChannelId}>, aby sterować muzyką.`);
  }
  assertMusicVoiceAllowed(interaction.member.voice.channel);

  let reply;
  switch (action) {
    case 'pauza':
      reply = player.pause() ? 'Pauza.' : 'Nie ma odtwarzanego utworu do wstrzymania.';
      break;
    case 'wznow':
      reply = player.resume() ? 'Gram dalej.' : 'Nie ma wstrzymanego utworu.';
      break;
    case 'next':
      reply = player.skip() ? 'Pomijam utwór.' : 'Nie ma utworu do pominięcia.';
      break;
    case 'stop':
      player.stop();
      reply = 'Zatrzymano muzykę i wyczyszczono kolejkę.';
      break;
    case 'leave':
      player.destroy();
      reply = 'Rozłączono z kanałem głosowym.';
      break;
  }

  void updatePanel(interaction.client, interaction.guildId);
  await interaction.editReply(reply);
}

async function addTracksAndReply(interaction, tracks, requestedChannelId, { skipped = 0, menuId } = {}) {
  const player = getGuildPlayer(interaction.client, interaction.guildId);
  const added = await player.enqueue(tracks, interaction, requestedChannelId);
  if (menuId) searchMenus.delete(menuId);
  const omitted = skipped + tracks.length - added.length;
  const lines = [`Dodano: **${clipText(added[0].title, 120)}**`];
  if (added.length > 1 || omitted) lines.push(`Dodane utwory: ${added.length}. Pominięte: ${omitted}.`);
  if (added[0].source === 'spotify') lines.push('Odtwarzane z YouTube · link ze Spotify.');
  await interaction.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
}

async function addInputFromInteraction(interaction, input, { choose = false } = {}) {
  assertGuildInteraction(interaction);
  assertTextChannelAllowed(interaction);
  const query = String(input || '').trim();
  if (!query) throw new Error('Podaj link albo nazwę utworu.');

  const voiceChannel = getTargetVoiceChannel(interaction);
  const player = getGuildPlayer(interaction.client, interaction.guildId);
  player.assertChannelAvailable(voiceChannel.id);
  const remainingSlots = player.remainingSlots;
  if (!remainingSlots) throw new Error('Kolejka jest pełna.');

  const spotifyTrack = isSpotifyTrack(query);
  if (spotifyTrack || (choose && !isUrl(query) && !isSpotifyUrl(query))) {
    const searchQuery = spotifyTrack ? await getSpotifyQuery(query) : query;
    await showSearchResults(interaction, searchQuery, voiceChannel.id, spotifyTrack);
    return;
  }

  const { tracks, skipped } = await resolveInputToTracks(query, interaction.user, remainingSlots);
  await addTracksAndReply(interaction, tracks, voiceChannel.id, { skipped });
}

function buildQueueEmbed(player) {
  const lines = [];
  if (player.current) {
    lines.push(`Teraz: **${clipText(player.current.title, 80)}**`);
  }

  if (player.queue.length > 0) {
    player.queue.slice(0, 10).forEach((track, index) => {
      lines.push(`${index + 1}. ${clipText(track.title, 80)} (${track.durationText || 'brak czasu'})`);
    });
  }

  if (lines.length === 0) {
    lines.push('Kolejka jest pusta.');
  }

  if (player.queue.length > 10) {
    lines.push(`...i jeszcze ${player.queue.length - 10} utworow.`);
  }

  return new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle('Kolejka muzyki')
    .setDescription(lines.join('\n'));
}

function buildPanelEmbed(player) {
  const settings = getSettings();
  const current = player.current;
  const queuePreview = player.queue
    .slice(0, 5)
    .map((track, index) => `${index + 1}. ${clipText(track.title, 70)}`)
    .join('\n') || 'Brak utworow w kolejce.';

  const embed = new EmbedBuilder()
    .setColor(current ? 0x2ECC71 : 0x5865F2)
    .setTitle('Panel muzyki')
    .setDescription(current
      ? `Teraz gra: **${clipText(current.title, 180)}**`
      : 'Nic teraz nie gra. Uzyj przycisku Szukaj albo komendy /muzyka graj.')
    .addFields(
      {
        name: 'Status',
        value: getStatusLabel(player.player.state.status),
        inline: true
      },
      {
        name: 'Kanal glosowy',
        value: player.voiceChannelId
          ? `<#${player.voiceChannelId}>`
          : settings.voiceChannelId
            ? `<#${settings.voiceChannelId}>`
            : 'wedlug uzytkownika',
        inline: true
      },
      {
        name: 'W kolejce',
        value: String(player.queue.length),
        inline: true
      },
      {
        name: 'Nastepne',
        value: queuePreview,
        inline: false
      }
    )
    .setFooter({
      text: current?.source === 'spotify'
        ? 'Odtwarzane z YouTube · link ze Spotify'
        : 'Muzyka jest dostępna poza kanałami Ranked.'
    })
    .setTimestamp();

  if (current?.thumbnail) {
    embed.setThumbnail(current.thumbnail);
  }

  if (current?.url) {
    embed.setURL(current.url);
  }

  return embed;
}

function buildControlRows(player) {
  const hasCurrent = Boolean(player.current);
  const hasQueue = player.queue.length > 0;

  const firstRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(BUTTONS.search)
      .setLabel('Szukaj')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(BUTTONS.resume)
      .setLabel('Play')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!hasCurrent || player.isPlaying),
    new ButtonBuilder()
      .setCustomId(BUTTONS.pause)
      .setLabel('Pauza')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasCurrent || player.isPaused),
    new ButtonBuilder()
      .setCustomId(BUTTONS.next)
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasCurrent && !hasQueue),
    new ButtonBuilder()
      .setCustomId(BUTTONS.stop)
      .setLabel('Stop')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!hasCurrent && !hasQueue)
  );

  const secondRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(BUTTONS.queue)
      .setLabel('Kolejka')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(BUTTONS.leave)
      .setLabel('Rozlacz')
      .setStyle(ButtonStyle.Secondary)
  );

  return [firstRow, secondRow];
}

function updatePanel(client, guildId) {
  const player = getGuildPlayer(client, guildId);
  player.panelUpdate = player.panelUpdate.then(async () => {
    const panelRef = getPanelRef(guildId);
    if (!panelRef) return;

    const channel = await client.channels.fetch(panelRef.channelId);
    if (!channel?.isTextBased()) return;

    const message = await channel.messages.fetch(panelRef.messageId);
    await message.edit({
      embeds: [buildPanelEmbed(player)],
      components: buildControlRows(player)
    });
  }).catch(error => {
    console.warn(`[music] Nie udało się odświeżyć panelu guild=${guildId}: ${error.message}`);
  });
  return player.panelUpdate;
}

async function publishPanel(interaction, targetChannel = interaction.channel) {
  assertGuildInteraction(interaction);
  if (!targetChannel?.isTextBased()) {
    throw new Error('Panel muzyki musi trafic na kanal tekstowy.');
  }

  const player = getGuildPlayer(interaction.client, interaction.guildId);
  const message = await targetChannel.send({
    embeds: [buildPanelEmbed(player)],
    components: buildControlRows(player)
  });

  rememberPanel(interaction.guildId, targetChannel.id, message.id);
  updateMusicSettings({ textChannelId: targetChannel.id });
  return message;
}

async function showSearchResults(interaction, query, voiceChannelId, fromSpotify) {
  const settings = getSettings();
  const results = await searchYouTube(query, settings.searchLimit);
  if (results.length === 0) {
    await interaction.editReply('Nie znaleziono wyników na YouTube.');
    return;
  }

  const menuId = `${SEARCH_SELECT_PREFIX}${interaction.id}`;
  const menu = new StringSelectMenuBuilder()
    .setCustomId(menuId)
    .setPlaceholder('Wybierz utwór do kolejki')
    .addOptions(results.map((track, index) => ({
      label: clipText(`${index + 1}. ${track.title}`, 100),
      description: clipText(`${track.channelName || 'YouTube'} · ${track.durationText || 'brak czasu'}`, 100),
      value: String(index)
    })));

  searchMenus.set(menuId, {
    userId: interaction.user.id,
    guildId: interaction.guildId,
    voiceChannelId,
    tracks: results.map(track => ({
      ...track,
      source: fromSpotify ? 'spotify' : track.source,
      requestedBy: interaction.user.id,
      requestedByTag: interaction.user.tag || interaction.user.username,
      originalQuery: query
    })),
    pending: false
  });
  setTimeout(() => searchMenus.delete(menuId), SEARCH_RESULT_LIFETIME_MS).unref();

  try {
    await interaction.editReply({
      content: `${fromSpotify ? 'Dopasowania na YouTube dla utworu ze Spotify' : 'Wyniki z YouTube'}: **${clipText(query, 120)}**`,
      components: [new ActionRowBuilder().addComponents(menu)],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    searchMenus.delete(menuId);
    throw error;
  }
}

async function showQueue(interaction) {
  assertGuildInteraction(interaction);
  assertTextChannelAllowed(interaction);
  const player = getGuildPlayer(interaction.client, interaction.guildId);
  await interaction.editReply({ embeds: [buildQueueEmbed(player)] });
}

function buildSearchModal() {
  const input = new TextInputBuilder()
    .setCustomId(SEARCH_INPUT_ID)
    .setLabel('Nazwa utworu albo link')
    .setPlaceholder('np. Metallica Nothing Else Matters albo link YouTube/Spotify')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(250);

  return new ModalBuilder()
    .setCustomId(SEARCH_MODAL_ID)
    .setTitle('Szukaj muzyki')
    .addComponents(new ActionRowBuilder().addComponents(input));
}

async function handleButton(interaction) {
  if (!Object.values(BUTTONS).includes(interaction.customId)) return false;

  try {
    if (interaction.customId === BUTTONS.search) {
      assertTextChannelAllowed(interaction);
      getTargetVoiceChannel(interaction);
      await interaction.showModal(buildSearchModal());
      return true;
    }

    await interaction.deferReply({ flags: EPHEMERAL_FLAGS });
    if (interaction.customId === BUTTONS.queue) {
      await showQueue(interaction);
    } else {
      const actions = {
        [BUTTONS.pause]: 'pauza',
        [BUTTONS.resume]: 'wznow',
        [BUTTONS.next]: 'next',
        [BUTTONS.stop]: 'stop',
        [BUTTONS.leave]: 'leave'
      };
      await controlPlayback(interaction, actions[interaction.customId]);
    }
  } catch (error) {
    console.error('[music] Blad przycisku:', error);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(error.message);
    } else {
      await interaction.reply({ content: error.message, flags: EPHEMERAL_FLAGS });
    }
  }
  return true;
}

async function handleModal(interaction) {
  if (interaction.customId !== SEARCH_MODAL_ID) return false;

  await interaction.deferReply({ flags: EPHEMERAL_FLAGS });
  try {
    const query = interaction.fields.getTextInputValue(SEARCH_INPUT_ID);
    await addInputFromInteraction(interaction, query, { choose: true });
  } catch (error) {
    console.error('[music] Blad modala wyszukiwania:', error);
    await interaction.editReply(error.message || 'Nie udalo sie wyszukac utworu.');
  }
  return true;
}

async function handleSelect(interaction) {
  if (!interaction.customId.startsWith(SEARCH_SELECT_PREFIX)) return false;

  await interaction.deferReply({ flags: EPHEMERAL_FLAGS });
  try {
    const menu = searchMenus.get(interaction.customId);
    if (!menu || menu.guildId !== interaction.guildId || menu.userId !== interaction.user.id) {
      throw new Error('To menu wygasło. Wyszukaj utwór ponownie.');
    }
    const track = menu.tracks[interaction.values[0]];
    if (!track?.url) throw new Error('Wybierz utwór z listy wyników.');
    if (menu.pending) throw new Error('Trwa dodawanie utworu z tego menu.');

    menu.pending = true;
    try {
      await addTracksAndReply(interaction, [track], menu.voiceChannelId, { menuId: interaction.customId });
    } finally {
      menu.pending = false;
    }
  } catch (error) {
    console.error('[music] Blad wyboru wyniku:', error);
    await interaction.editReply(error.message || 'Nie udalo sie dodac utworu.');
  }
  return true;
}

function setupMusic(client) {
  client.once('clientReady', () => {
    for (const guildId of client.guilds.cache.keys()) {
      void updatePanel(client, guildId);
    }
  });

  client.on('voiceStateUpdate', (oldState, newState) => {
    if (oldState.channelId === newState.channelId) return;
    const player = guildPlayers.get(newState.guild.id);
    if (!player?.voiceChannelId) return;

    if (newState.id === client.user?.id) {
      if (isRankedVoiceChannel(newState.channel) ||
          (!newState.channelId && oldState.channelId === player.voiceChannelId && !player.connecting)) {
        player.destroy();
        return;
      }
      if (newState.channelId && oldState.channelId === player.voiceChannelId) {
        if (player.connecting || (player.settings.voiceChannelId && player.settings.voiceChannelId !== newState.channelId)) {
          player.destroy();
          return;
        }
        player.clearEmptyChannelTimer();
        player.voiceChannelId = newState.channelId;
        void updatePanel(client, player.guildId);
      }
    }

    const channel = newState.channelId === player.voiceChannelId ? newState.channel : oldState.channel;
    player.watchVoiceChannel(channel);
  });

  client.on('channelUpdate', (_previous, channel) => {
    const player = guildPlayers.get(channel.guild?.id);
    if (player?.voiceChannelId === channel.id && isRankedVoiceChannel(channel)) player.destroy();
  });

  client.on('interactionCreate', async interaction => {
    try {
      if (interaction.isButton()) {
        await handleButton(interaction);
      } else if (interaction.isModalSubmit()) {
        await handleModal(interaction);
      } else if (interaction.isStringSelectMenu()) {
        await handleSelect(interaction);
      }
    } catch (error) {
      console.error('[music] Blad interakcji:', error);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply('Wystapil blad modulu muzyki.').catch(() => {});
      } else {
        await interaction.reply({
          content: 'Wystapil blad modulu muzyki.',
          flags: EPHEMERAL_FLAGS
        }).catch(() => {});
      }
    }
  });
}

module.exports = {
  setupMusic,
  addInputFromInteraction,
  assertMusicVoiceAllowed,
  controlPlayback,
  publishPanel,
  showQueue,
  updateMusicSettings,
  getSettings,
  getGuildPlayer,
  updatePanel,
  clipText
};
