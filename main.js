const { app, BrowserWindow, globalShortcut, ipcMain, dialog, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const { spawn, exec } = require('child_process');

// Optimizaciones de alto rendimiento y bajo consumo de RAM y GPU para Chromium/Electron
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=192');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('renderer-process-limit', '2');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-breakpad');

let mainWindow;

const IS_PACKAGED = app.isPackaged;
const APP_ROOT = __dirname;
const RESOURCES_ROOT = IS_PACKAGED ? process.resourcesPath : APP_ROOT;
const DATA_DIR = IS_PACKAGED ? path.join(app.getPath('userData'), 'data') : path.join(APP_ROOT, 'data');
const DOWNLOADS_DIR = IS_PACKAGED ? path.join(os.homedir(), 'Music', 'SSpotify') : path.join(APP_ROOT, 'Descargas_MP3');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const STREAM_CACHE_DIR = path.join(DATA_DIR, 'stream_cache');
const STREAM_CACHE_INDEX_FILE = path.join(STREAM_CACHE_DIR, 'index.json');
const DEFAULT_CACHE_LIMIT_MB = 3072; // 3 GB LRU automático
const BIN_DIR = path.join(RESOURCES_ROOT, 'bin');
const YTDLP_PATH = path.join(BIN_DIR, 'yt-dlp.exe');
const FFMPEG_PATH = path.join(BIN_DIR, 'ffmpeg.exe');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const ICON_PATH = fs.existsSync(path.join(RESOURCES_ROOT, 'assets', 'icon.ico'))
  ? path.join(RESOURCES_ROOT, 'assets', 'icon.ico')
  : path.join(APP_ROOT, 'assets', 'icon.ico');
const DEFAULT_GITHUB_REPO = 'iansitooas/SSpotify-App';
const PUBLIC_OTA_VERSION_URL = 'https://iansitooas.github.io/SSpotify-App/ota/version.json';
const PUBLIC_WINDOWS_SETUP_URL = 'https://github.com/iansitooas/SSpotify-App/releases/latest/download/SSpotify-Setup.exe';

if (process.platform === 'win32') {
  app.setAppUserModelId('com.sspotify.desktop');
}

function ensureWindowsShortcuts() {
  if (process.platform !== 'win32' || IS_PACKAGED) return;
  try {
    const startMenuDir = path.join(
      app.getPath('appData'),
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs'
    );
    const distSSpotifyExe = path.join(APP_ROOT, 'node_modules', 'electron', 'dist', 'SSpotify.exe');
    const rootSSpotifyExe = path.join(APP_ROOT, 'SSpotify.exe');
    const launcherExe = fs.existsSync(distSSpotifyExe)
      ? distSSpotifyExe
      : fs.existsSync(rootSSpotifyExe)
        ? rootSSpotifyExe
        : process.execPath;

    ['Spotify.lnk', 'SSpotify.lnk'].forEach((fileName) => {
      const lnkPath = path.join(startMenuDir, fileName);
      shell.writeShortcutLink(lnkPath, {
        target: launcherExe,
        args: '',
        cwd: APP_ROOT,
        description: 'SSpotify — Reproductor y Descargador MP3 Offline',
        icon: ICON_PATH,
        iconIndex: 0,
        appUserModelId: 'com.sspotify.desktop'
      });
    });
  } catch {}
}

function getValidDownloadFolder(configured) {
  if (configured && typeof configured === 'string') {
    try {
      if (!fs.existsSync(configured)) {
        fs.mkdirSync(configured, { recursive: true });
      }
      fs.accessSync(configured, fs.constants.W_OK);
      return configured;
    } catch {}
  }
  try {
    if (!fs.existsSync(DOWNLOADS_DIR)) {
      fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
    }
    fs.accessSync(DOWNLOADS_DIR, fs.constants.W_OK);
    return DOWNLOADS_DIR;
  } catch {
    const userMusic = path.join(os.homedir(), 'Music', 'SSpotify_Descargas');
    try {
      if (!fs.existsSync(userMusic)) fs.mkdirSync(userMusic, { recursive: true });
      return userMusic;
    } catch {
      return os.tmpdir();
    }
  }
}

function ensureDirectories() {
  [DATA_DIR, DOWNLOADS_DIR, COVERS_DIR, BIN_DIR].forEach((dir) => {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    } catch {}
  });
  if (!fs.existsSync(LIBRARY_FILE)) {
    const initialData = {
      tracks: [],
      playlists: [
        {
          id: 'favs',
          name: 'Favoritos',
          description: 'Tus canciones favoritas guardadas',
          trackIds: [],
          createdAt: Date.now()
        }
      ],
      settings: {
        downloadFolder: getValidDownloadFolder(DOWNLOADS_DIR),
        audioQuality: '0' // 0 = best (320kbps MP3)
      }
    };
    try {
      fs.writeFileSync(LIBRARY_FILE, JSON.stringify(initialData, null, 2), 'utf8');
    } catch {}
  }
}

let libraryCache = null;
const searchCache = new Map();

function loadLibrary(forceDisk = false) {
  if (libraryCache && !forceDisk) {
    return libraryCache;
  }
  ensureDirectories();
  try {
    const raw = fs.readFileSync(LIBRARY_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data.tracks) data.tracks = [];
    if (!data.playlists) data.playlists = [];
    if (!data.settings) {
      data.settings = {
        downloadFolder: DOWNLOADS_DIR,
        audioQuality: '0',
        githubRepo: '',
        githubBranch: 'main',
        storageMode: 'local', // 'local' | 'drive'
        driveFolder: '',
        driveSubfolderName: 'SSpotify_Musica',
        driveApiFolderId: '',
        driveAccessToken: '',
        driveAccountName: ''
      };
    }
    if (!data.settings.storageMode) data.settings.storageMode = 'local';
    if (!data.settings.driveSubfolderName) data.settings.driveSubfolderName = 'SSpotify_Musica';
    // Exigir que la cuenta de Google Drive haya sido autenticada con token OAuth 2.0 real (contraseña + permisos)
    if (
      data.settings.driveAccountName &&
      !data.settings.driveAccessToken &&
      !data.settings.driveRefreshToken
    ) {
      data.settings.driveAccountName = '';
    }
    if ((data.settings.storageMode === 'drive' || data.settings.storageMode === 'both') && !data.settings.driveAccountName) {
      data.settings.storageMode = 'local';
    }
    // Auto-corregir rutas guardadas de otras computadoras (evita error EPERM)
    data.settings.downloadFolder = getValidDownloadFolder(data.settings.downloadFolder);

    if (!data.profile) {
      data.profile = {
        id: 'SSP-' + Math.random().toString(36).substring(2, 6).toUpperCase(),
        username: process.env.USERNAME || 'Usuario',
        avatarPath: ''
      };
    }
    // Re-vincular archivos en la carpeta de descargas actual si la ruta absoluta anterior pertenecía a otra PC
    const safeDl = data.settings.downloadFolder;
    data.tracks.forEach((t) => {
      if (t.filePath && !fs.existsSync(t.filePath)) {
        const localCandidate = path.join(safeDl, path.basename(t.filePath));
        if (fs.existsSync(localCandidate)) {
          t.filePath = localCandidate;
        }
      }
      if (t.coverPath && !fs.existsSync(t.coverPath)) {
        const localCover = path.join(COVERS_DIR, path.basename(t.coverPath));
        if (fs.existsSync(localCover)) {
          t.coverPath = localCover;
        }
      }
    });
    // Conservar canciones descargadas offline existentes + canciones en modo streaming (o playlists vinculadas)
    data.tracks = data.tracks.filter(
      (t) =>
        (t.filePath && fs.existsSync(t.filePath)) ||
        t.storageMode === 'stream' ||
        t.storageMode === 'drive' ||
        Boolean(t.sourceUrl)
    );
    data.tracks.forEach((t) => {
      if (t.storageMode === 'drive' && !(t.filePath && fs.existsSync(t.filePath))) {
        t.storageMode = 'stream';
      }
    });
    if (!Number.isFinite(Number(data.settings.cacheLimitMb)) || Number(data.settings.cacheLimitMb) < 256) {
      data.settings.cacheLimitMb = DEFAULT_CACHE_LIMIT_MB;
    }
    libraryCache = data;
    return libraryCache;
  } catch (err) {
    libraryCache = {
      tracks: [],
      playlists: [],
      profile: {
        id: 'SSP-' + Math.random().toString(36).substring(2, 6).toUpperCase(),
        username: process.env.USERNAME || 'Usuario',
        avatarPath: ''
      },
      settings: {
        downloadFolder: DOWNLOADS_DIR,
        audioQuality: '0',
        githubRepo: '',
        githubBranch: 'main',
        cacheLimitMb: DEFAULT_CACHE_LIMIT_MB
      }
    };
    return libraryCache;
  }
}

function saveLibrary(data) {
  libraryCache = data;
  ensureDirectories();
  fs.promises.writeFile(LIBRARY_FILE, JSON.stringify(data, null, 2), 'utf8').catch(() => {});
}

function sanitizeFilename(name) {
  return (name || 'cancion')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

// Helper for HTTPS GET with redirects
function fetchUrlBuffer(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
          ...headers
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, url).toString();
          return fetchUrlBuffer(nextUrl, headers).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} al conectar con ${url}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    req.on('error', reject);
  });
}

async function ensureFfmpeg(sendProgress) {
  if (fs.existsSync(FFMPEG_PATH)) {
    return FFMPEG_PATH;
  }
  try {
    const systemFfmpeg = await new Promise((resolve) => {
      exec('where ffmpeg', (err, stdout) => {
        if (!err && stdout.trim()) resolve(stdout.trim().split(/\r?\n/)[0]);
        else resolve('');
      });
    });
    if (systemFfmpeg && fs.existsSync(systemFfmpeg)) {
      return systemFfmpeg;
    }
  } catch {}

  if (sendProgress) {
    try {
      sendProgress({
        type: 'item-progress',
        percent: 25,
        stage: 'Instalando conversor de MP3 (ffmpeg.exe)...'
      });
    } catch {}
  }
  try {
    const downloadUrl = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b5.0/win32-x64';
    const buf = await fetchUrlBuffer(downloadUrl);
    let finalBuf = buf;
    if (buf && buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      finalBuf = zlib.gunzipSync(buf);
    }
    fs.writeFileSync(FFMPEG_PATH, finalBuf);
    return FFMPEG_PATH;
  } catch {
    return '';
  }
}

const TARGET_DOWNLOAD_LUFS = -16;

function buildNormalizedMp3YtDlpArgs(tempOutputTemplate, targetSource, ffmpegPath = '') {
  const args = [
    '--no-playlist',
    '--no-check-certificates',
    '--concurrent-fragments',
    '4',
    '-x',
    '--audio-format',
    'mp3',
    '--audio-quality',
    '0',
    '--add-metadata',
    '--postprocessor-args',
    `ffmpeg:-af loudnorm=I=${TARGET_DOWNLOAD_LUFS}:TP=-1.5:LRA=11`,
    '--newline'
  ];
  const ffmpegDir = ffmpegPath && fs.existsSync(ffmpegPath)
    ? path.dirname(ffmpegPath)
    : (fs.existsSync(BIN_DIR) ? BIN_DIR : '');
  if (ffmpegDir) {
    args.push('--ffmpeg-location', ffmpegDir);
  }
  args.push('-o', tempOutputTemplate, targetSource);
  return args;
}

async function ensureYtDlp(sendProgress) {
  ensureDirectories();
  await ensureFfmpeg(sendProgress);
  if (fs.existsSync(YTDLP_PATH)) {
    return YTDLP_PATH;
  }
  if (sendProgress) {
    sendProgress({
      type: 'item-progress',
      percent: 10,
      stage: 'Descargando motor yt-dlp.exe por primera vez...'
    });
  }
  const downloadUrl = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe';
  const buf = await fetchUrlBuffer(downloadUrl);
  fs.writeFileSync(YTDLP_PATH, buf);
  return YTDLP_PATH;
}

// Parse Spotify URL (track, playlist, album) via Spotify Embed __NEXT_DATA__
function parseSpotifyUrlInfo(inputUrl) {
  try {
    const u = new URL(inputUrl.trim());
    if (!u.hostname.includes('spotify.com')) return null;
    // Matches /track/ID, /playlist/ID, /album/ID (with optional /intl-xx/ prefix)
    const match = u.pathname.match(/\/(track|playlist|album)\/([a-zA-Z0-9]+)/);
    if (!match) return null;
    return { type: match[1], id: match[2] };
  } catch {
    return null;
  }
}

let spotifyWebTokenCache = { token: '', expiry: 0 };

async function getSpotifyWebAccessToken() {
  if (spotifyWebTokenCache.token && Date.now() < spotifyWebTokenCache.expiry) {
    return spotifyWebTokenCache.token;
  }

  try {
    const token = await new Promise((resolve) => {
      let done = false;
      const ses = session.fromPartition('persist:spotify_anon_session');

      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try { probeWin.destroy(); } catch {}
          resolve('');
        }
      }, 5000);

      const filter = { urls: ['https://*.spotify.com/*'] };
      const onHeaders = (details, callback) => {
        const auth = details.requestHeaders?.authorization || details.requestHeaders?.Authorization;
        if (auth && auth.startsWith('Bearer ') && !done) {
          done = true;
          clearTimeout(timer);
          const t = auth.slice(7).trim();
          try { probeWin.destroy(); } catch {}
          resolve(t);
        }
        callback({ requestHeaders: details.requestHeaders });
      };

      ses.webRequest.onBeforeSendHeaders(filter, onHeaders);

      const probeWin = new BrowserWindow({
        show: false,
        width: 320,
        height: 240,
        webPreferences: {
          session: ses,
          images: false
        }
      });

      probeWin.loadURL('https://open.spotify.com/').catch(() => {});
    });

    if (token) {
      spotifyWebTokenCache = { token, expiry: Date.now() + 45 * 60 * 1000 };
      return token;
    }
  } catch {}

  return '';
}

async function fetchAllSpotifyPlaylistTracks(playlistId, accessToken, defaultCover = '') {
  const items = [];
  let nextUrl = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100`;

  while (nextUrl) {
    const data = await new Promise((resolve) => {
      try {
        const u = new URL(nextUrl);
        const req = https.request(
          u,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
            }
          },
          (res) => {
            let raw = '';
            res.on('data', (c) => (raw += c.toString('utf8')));
            res.on('end', () => {
              try {
                resolve(JSON.parse(raw));
              } catch {
                resolve(null);
              }
            });
          }
        );
        req.on('error', () => resolve(null));
        req.end();
      } catch {
        resolve(null);
      }
    });

    if (!data || !Array.isArray(data.items) || data.items.length === 0) break;

    for (const entry of data.items) {
      const track = entry?.track;
      if (!track || !track.name) continue;
      const title = track.name;
      const artist = Array.isArray(track.artists)
        ? track.artists.map((a) => a.name).join(', ')
        : 'Artista';
      const durationSec = track.duration_ms ? Math.round(track.duration_ms / 1000) : 0;
      const thumb =
        (Array.isArray(track.album?.images) && track.album.images.length > 0
          ? track.album.images[0].url
          : '') || defaultCover;
      items.push({
        title,
        artist,
        duration: durationSec,
        thumbnail: thumb,
        searchQuery: `${artist} - ${title} audio`,
        trackOrder: items.length + 1
      });
    }

    nextUrl = data.next || null;
  }

  return items;
}

async function resolveSpotifyItems(inputUrl) {
  const info = parseSpotifyUrlInfo(inputUrl);
  if (!info) {
    throw new Error('Enlace de Spotify no válido. Usa un link de canción, playlist o álbum.');
  }

  const embedUrl = `https://open.spotify.com/embed/${info.type}/${info.id}`;
  const html = (await fetchUrlBuffer(embedUrl)).toString('utf8');

  const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (nextDataMatch) {
    const json = JSON.parse(nextDataMatch[1]);
    const entity = json?.props?.pageProps?.state?.data?.entity;
    if (entity) {
      const coverImages = entity.visualIdentity?.image || entity.coverArt?.sources || [];
      const defaultCover =
        coverImages.length > 0 ? coverImages[coverImages.length - 1].url || coverImages[0].url : '';

      if (info.type === 'track') {
        const title = entity.title || entity.name || 'Canción de Spotify';
        const artist =
          entity.subtitle ||
          (Array.isArray(entity.artists) ? entity.artists.map((a) => a.name).join(', ') : 'Artista');
        const durationSec = entity.duration ? Math.round(entity.duration / 1000) : 0;
        return {
          sourceType: 'spotify-track',
          collectionTitle: title,
          items: [
            {
              title,
              artist,
              duration: durationSec,
              thumbnail: defaultCover,
              searchQuery: `${artist} - ${title} audio`
            }
          ]
        };
      } else {
        // Playlist or Album
        const collectionTitle = entity.title || entity.name || 'Playlist de Spotify';
        const trackList = entity.trackList || [];
        let items = trackList.map((t, idx) => {
          const title = t.title || 'Canción';
          const artist = (t.subtitle || '').replace(/\u00a0/g, ' ').trim();
          const durationSec = t.duration ? Math.round(t.duration / 1000) : 0;
          return {
            title,
            artist,
            duration: durationSec,
            thumbnail: defaultCover,
            searchQuery: `${artist} - ${title} audio`,
            trackOrder: idx + 1
          };
        });

        // Si es una playlist, obtener TODAS las canciones sin límite de 100 mediante paginación completa
        if (info.type === 'playlist') {
          try {
            const token = await getSpotifyWebAccessToken();
            if (token) {
              const fullList = await fetchAllSpotifyPlaylistTracks(info.id, token, defaultCover);
              if (fullList.length > items.length) {
                items = fullList;
              }
            }
          } catch {}
        }

        if (items.length > 0) {
          return {
            sourceType: `spotify-${info.type}`,
            collectionTitle,
            items
          };
        }
      }
    }
  }

  // Fallback to oEmbed if embed layout changes
  const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(inputUrl)}`;
  const oembedRaw = (await fetchUrlBuffer(oembedUrl)).toString('utf8');
  const oembed = JSON.parse(oembedRaw);
  return {
    sourceType: 'spotify-oembed',
    collectionTitle: oembed.title || 'Spotify',
    items: [
      {
        title: oembed.title || 'Canción de Spotify',
        artist: 'Spotify',
        duration: 0,
        thumbnail: oembed.thumbnail_url || '',
        searchQuery: `${oembed.title} audio`
      }
    ]
  };
}

function extractJsonFromYtDlp(stdout) {
  if (!stdout || typeof stdout !== 'string') {
    throw new Error('yt-dlp no devolvió ninguna salida');
  }
  const lines = stdout.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        return JSON.parse(line);
      } catch {}
    }
  }
  const firstBrace = stdout.indexOf('{');
  const lastBrace = stdout.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(stdout.slice(firstBrace, lastBrace + 1));
    } catch {}
  }
  throw new Error('No se pudo procesar la información del video o playlist');
}

function parseYoutubeUrl(urlOrText) {
  if (!urlOrText || typeof urlOrText !== 'string') return null;
  let text = urlOrText.trim();

  // Detectar y auto-completar URLs de YouTube sin https://
  if (/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(text)) {
    if (!/^https?:\/\//i.test(text)) {
      text = 'https://' + text;
    }
  } else {
    return null;
  }

  try {
    const u = new URL(text);
    const host = u.hostname.toLowerCase();

    // Shorts: /shorts/VIDEO_ID
    const shortsMatch = u.pathname.match(/\/shorts\/([a-zA-Z0-9_-]{11})/i);
    if (shortsMatch) {
      const vid = shortsMatch[1];
      return { type: 'video', id: vid, url: `https://www.youtube.com/watch?v=${vid}` };
    }

    // Embed: /embed/VIDEO_ID
    const embedMatch = u.pathname.match(/\/embed\/([a-zA-Z0-9_-]{11})/i);
    if (embedMatch) {
      const vid = embedMatch[1];
      return { type: 'video', id: vid, url: `https://www.youtube.com/watch?v=${vid}` };
    }

    // youtu.be/VIDEO_ID
    if (host.includes('youtu.be')) {
      const idPart = u.pathname.slice(1).split(/[/?#]/)[0];
      if (idPart && idPart.length >= 11) {
        const vid = idPart.slice(0, 11);
        return { type: 'video', id: vid, url: `https://www.youtube.com/watch?v=${vid}` };
      }
    }

    const listId = u.searchParams.get('list');
    const videoId = u.searchParams.get('v');

    // Si tiene videoId, preferimos descargar ese video (canción)
    if (videoId && videoId.length >= 11) {
      const vid = videoId.slice(0, 11);
      return {
        type: 'video',
        id: vid,
        listId: (listId && !listId.startsWith('RD') && !listId.startsWith('LL') && !listId.startsWith('WL')) ? listId : null,
        url: `https://www.youtube.com/watch?v=${vid}`
      };
    }

    // Si solo tiene list (es una playlist de YouTube)
    if (listId) {
      return {
        type: 'playlist',
        listId,
        url: `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`
      };
    }

    return null;
  } catch {
    return null;
  }
}

// Run yt-dlp and collect stdout
function runYtDlpJson(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      YTDLP_PATH,
      [...args, '--no-warnings', '--no-check-certificates', '--encoding', 'utf-8'],
      { windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    proc.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    proc.on('close', (code) => {
      if (code !== 0 && !stdout.trim()) {
        return reject(new Error(stderr.trim() || `yt-dlp finalizó con código ${code}`));
      }
      resolve(stdout);
    });
    proc.on('error', reject);
  });
}

async function resolveYoutubeOrSearch(queryOrUrl) {
  const trimmed = queryOrUrl.trim();

  // Soporte directo para códigos de Playlist Compartida (SSP-PL:...)
  if (trimmed.startsWith('SSP-PL:')) {
    try {
      const b64 = trimmed.slice(7).trim();
      const compressed = Buffer.from(b64, 'base64url');
      const jsonStr = zlib.inflateRawSync(compressed).toString('utf8');
      const payload = JSON.parse(jsonStr);
      const items = (payload.tracks || []).map((t) => ({
        title: t.t || 'Canción',
        artist: t.a || 'Artista',
        duration: t.d || 0,
        thumbnail: t.i || '',
        searchQuery: `${t.a || ''} - ${t.t || ''} audio`.trim()
      }));
      return {
        sourceType: 'shared-playlist',
        collectionTitle: payload.name
          ? `${payload.name}${payload.by ? ` (de @${payload.by})` : ''}`
          : 'Playlist Compartida',
        targetPlaylistCleanName: payload.name || 'Playlist Compartida',
        items
      };
    } catch {
      throw new Error('El código de playlist compartida (SSP-PL) no es válido o está incompleto.');
    }
  }

  const cacheKey = trimmed.toLowerCase();
  if (searchCache.has(cacheKey)) {
    return searchCache.get(cacheKey);
  }

  // 1. Soporte directo para enlaces de YouTube (video, shorts, youtu.be, playlist o music.youtube.com)
  const ytInfo = parseYoutubeUrl(trimmed);
  if (ytInfo) {
    let result;
    if (ytInfo.type === 'video') {
      // Intento ultra rápido por oEmbed oficial de YouTube (<100ms sin subproceso)
      try {
        const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${ytInfo.id}&format=json`;
        const buf = await fetchUrlBuffer(oembedUrl);
        const data = JSON.parse(buf.toString('utf8'));

        let title = (data.title || 'Canción de YouTube').trim();
        let artist = (data.author_name || 'YouTube').trim();

        if (title.includes(' - ')) {
          const parts = title.split(' - ');
          artist = parts[0].trim();
          title = parts.slice(1).join(' - ').trim();
        }
        title = title.replace(/\s*(\(|\[)(official\s*(music\s*)?video|video\s*oficial|audio\s*oficial|official\s*audio|lyric\s*video|letra|lyrics|hd|4k)(\)|\])/gi, '').trim();

        const thumb = data.thumbnail_url || `https://i.ytimg.com/vi/${ytInfo.id}/hqdefault.jpg`;
        result = {
          sourceType: 'youtube-video',
          collectionTitle: title || data.title,
          targetPlaylistCleanName: '',
          items: [
            {
              title: title || data.title,
              artist: artist || 'YouTube',
              duration: 0,
              thumbnail: thumb,
              url: ytInfo.url,
              searchQuery: `${artist} - ${title} audio`
            }
          ]
        };
      } catch {
        // Fallback con yt-dlp
        await ensureYtDlp();
        const out = await runYtDlpJson(['--no-playlist', '--dump-single-json', ytInfo.url]);
        const data = extractJsonFromYtDlp(out);
        const thumb = data.thumbnail || (data.id ? `https://i.ytimg.com/vi/${data.id}/hqdefault.jpg` : '');
        result = {
          sourceType: 'youtube-video',
          collectionTitle: data.title || 'Video de YouTube',
          targetPlaylistCleanName: '',
          items: [
            {
              title: data.track || data.title || 'Canción',
              artist: data.artist || data.uploader || data.channel || 'YouTube',
              duration: data.duration || 0,
              thumbnail: thumb,
              url: ytInfo.url,
              searchQuery: `${data.artist || data.uploader || ''} - ${data.title || ''} audio`
            }
          ]
        };
      }
    } else if (ytInfo.type === 'playlist') {
      await ensureYtDlp();
      const out = await runYtDlpJson(['--flat-playlist', '--dump-single-json', ytInfo.url]);
      const data = extractJsonFromYtDlp(out);
      const entries = Array.isArray(data.entries) ? data.entries : [];
      const items = entries
        .filter((e) => e && (e.id || e.url))
        .map((e) => {
          const videoUrl = e.url?.startsWith('http')
            ? e.url
            : `https://www.youtube.com/watch?v=${e.id || e.url}`;
          const thumb =
            (Array.isArray(e.thumbnails) && e.thumbnails.length > 0
              ? e.thumbnails[e.thumbnails.length - 1].url
              : '') || (e.id ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : '');
          return {
            title: e.title || 'Pista de YouTube',
            artist: e.uploader || e.channel || data.title || 'YouTube',
            duration: e.duration || 0,
            thumbnail: thumb,
            url: videoUrl,
            searchQuery: `${e.uploader || ''} - ${e.title || ''} audio`
          };
        });
      result = {
        sourceType: 'youtube-playlist',
        collectionTitle: data.title || 'Playlist de YouTube',
        targetPlaylistCleanName: data.title || 'Playlist de YouTube',
        items
      };
    }

    if (result) {
      if (searchCache.size > 40) {
        const firstKey = searchCache.keys().next().value;
        searchCache.delete(firstKey);
      }
      searchCache.set(cacheKey, result);
      return result;
    }
  }

  await ensureYtDlp();
  const isUrl = /^https?:\/\//i.test(trimmed);

  let result;
  if (isUrl && trimmed.includes('spotify.com')) {
    result = await resolveSpotifyItems(trimmed);
  } else if (isUrl) {
    const out = await runYtDlpJson(['--flat-playlist', '--dump-single-json', trimmed]);
    const data = extractJsonFromYtDlp(out);

    if (data._type === 'playlist' && Array.isArray(data.entries)) {
      const items = data.entries
        .filter((e) => e && (e.id || e.url))
        .map((e, idx) => {
          const videoUrl = e.url?.startsWith('http')
            ? e.url
            : `https://www.youtube.com/watch?v=${e.id || e.url}`;
          const thumb =
            (Array.isArray(e.thumbnails) && e.thumbnails.length > 0
              ? e.thumbnails[e.thumbnails.length - 1].url
              : '') || (e.id ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : '');
          return {
            title: e.title || 'Pista de YouTube',
            artist: e.uploader || e.channel || data.title || 'YouTube',
            duration: e.duration || 0,
            thumbnail: thumb,
            url: videoUrl,
            trackOrder: idx + 1
          };
        });
      result = {
        sourceType: 'youtube-playlist',
        collectionTitle: data.title || 'Playlist de YouTube',
        targetPlaylistCleanName: data.title || 'Playlist de YouTube',
        items
      };
    } else {
      const thumb =
        data.thumbnail ||
        (data.id ? `https://i.ytimg.com/vi/${data.id}/hqdefault.jpg` : '');
      result = {
        sourceType: 'youtube-video',
        collectionTitle: data.title || 'Video de YouTube',
        targetPlaylistCleanName: '',
        items: [
          {
            title: data.track || data.title || 'Canción',
            artist: data.artist || data.uploader || data.channel || 'YouTube',
            duration: data.duration || 0,
            thumbnail: thumb,
            url: data.webpage_url || trimmed
          }
        ]
      };
    }
  } else {
    // Búsqueda rápida en YouTube Music (InnerTube) con respaldo automático en yt-dlp
    let items = [];
    try {
      items = await searchYoutubeMusicInnerTube(trimmed, 15);
    } catch {}
    if (!items.length) {
      await ensureYtDlp(() => {});
      const out = await runYtDlpJson(['--flat-playlist', '--dump-single-json', `ytsearch12:${trimmed}`]);
      const data = extractJsonFromYtDlp(out);
      const entries = Array.isArray(data.entries) ? data.entries : [];
      items = entries.map((e) => ({
        videoId: e.id || '',
        title: e.title || trimmed,
        artist: e.uploader || e.channel || 'YouTube',
        duration: e.duration || 0,
        thumbnail:
          (Array.isArray(e.thumbnails) && e.thumbnails.length > 0
            ? e.thumbnails[e.thumbnails.length - 1].url
            : '') || (e.id ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : ''),
        url: e.url?.startsWith('http') ? e.url : `https://www.youtube.com/watch?v=${e.id}`
      }));
    }
    result = {
      sourceType: 'search',
      collectionTitle: `Resultados para "${trimmed}"`,
      items
    };
  }

  if (searchCache.size > 40) {
    const firstKey = searchCache.keys().next().value;
    searchCache.delete(firstKey);
  }
  searchCache.set(cacheKey, result);
  return result;
}

async function downloadCoverImage(url, trackId) {
  if (!url) return '';
  try {
    const buf = await fetchUrlBuffer(url);
    const coverPath = path.join(COVERS_DIR, `${trackId}.jpg`);
    fs.writeFileSync(coverPath, buf);
    return coverPath;
  } catch {
    return '';
  }
}

let activeDownloadProcess = null;
let cancelQueueRequested = false;

function detectInstalledGoogleDriveRoot() {
  const candidates = [
    'G:\\Mi unidad',
    'G:\\My Drive',
    'H:\\Mi unidad',
    'H:\\My Drive',
    path.join(os.homedir(), 'Google Drive'),
    path.join(os.homedir(), 'Mi unidad')
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return '';
}

function getOrganizedDriveFolderPath(settings) {
  const subfolder = sanitizeFilename(settings?.driveSubfolderName || 'SSpotify_Musica');
  const baseFolder = (settings?.driveFolder || '').trim();
  if (!baseFolder) return '';

  const baseName = path.basename(baseFolder);
  const fullPath =
    baseName.toLowerCase() === subfolder.toLowerCase()
      ? baseFolder
      : path.join(baseFolder, subfolder);

  try {
    if (!fs.existsSync(fullPath)) {
      fs.mkdirSync(fullPath, { recursive: true });
    }
  } catch {}
  return fullPath;
}

// Crear carpeta organizada en Google Drive vía REST API v3
const GOOGLE_OAUTH_CLIENT_ID = '202264815644.apps.googleusercontent.com';
const GOOGLE_OAUTH_CLIENT_SECRET = 'X4Z3ca8xfWDb1Voo-F9a7ZxJ';

function exchangeCodeForGoogleTokens(code, redirectUri) {
  return new Promise((resolve) => {
    const body = new URLSearchParams({
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    }).toString();

    const req = https.request(
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString('utf8')));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            if (parsed.access_token) {
              return resolve({
                ok: true,
                accessToken: parsed.access_token,
                refreshToken: parsed.refresh_token || '',
                idToken: parsed.id_token || '',
                expiresIn: parsed.expires_in || 3500
              });
            }
            resolve({ ok: false, error: parsed.error_description || parsed.error || 'Token inválido' });
          } catch (e) {
            resolve({ ok: false, error: e.message });
          }
        });
      }
    );
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.write(body);
    req.end();
  });
}

function refreshGoogleAccessToken(refreshToken) {
  return new Promise((resolve) => {
    if (!refreshToken) return resolve('');
    const body = new URLSearchParams({
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    }).toString();

    const req = https.request(
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString('utf8')));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            resolve(parsed.access_token || '');
          } catch {
            resolve('');
          }
        });
      }
    );
    req.on('error', () => resolve(''));
    req.write(body);
    req.end();
  });
}

async function getValidGoogleAccessToken(lib) {
  const settings = lib?.settings || {};
  const now = Date.now();
  if (settings.driveAccessToken && settings.driveTokenExpiry && now < settings.driveTokenExpiry) {
    return settings.driveAccessToken;
  }
  if (settings.driveRefreshToken) {
    const newToken = await refreshGoogleAccessToken(settings.driveRefreshToken);
    if (newToken) {
      settings.driveAccessToken = newToken;
      settings.driveTokenExpiry = now + 50 * 60 * 1000;
      saveLibrary(lib);
      return newToken;
    }
  }
  return settings.driveAccessToken || '';
}

function httpsGetJson(url, accessToken) {
  return new Promise((resolve) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken.trim()}`
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString('utf8')));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function fetchGoogleDriveUserProfile(accessToken, idToken = '') {
  // 1. Extraer email verificado directamente del JWT id_token firmado por Google si está presente
  if (idToken && idToken.includes('.')) {
    try {
      const payloadB64 = idToken.split('.')[1];
      const decoded = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));
      if (decoded && decoded.email) {
        return {
          ok: true,
          email: decoded.email,
          displayName: decoded.name || decoded.email.split('@')[0],
          photoLink: decoded.picture || ''
        };
      }
    } catch {}
  }

  if (!accessToken) {
    return { ok: false, email: '', displayName: '', photoLink: '' };
  }

  // 2. Consultar endpoint oficial OAuth2 UserInfo de Google
  const uInfo = await httpsGetJson('https://www.googleapis.com/oauth2/v2/userinfo', accessToken);
  if (uInfo && uInfo.email) {
    return {
      ok: true,
      email: uInfo.email,
      displayName: uInfo.name || uInfo.email.split('@')[0],
      photoLink: uInfo.picture || ''
    };
  }

  // 3. Consultar endpoint Google Drive v3 about?fields=user
  const dAbout = await httpsGetJson(
    'https://www.googleapis.com/drive/v3/about?fields=user',
    accessToken
  );
  if (dAbout && dAbout.user && dAbout.user.emailAddress) {
    return {
      ok: true,
      email: dAbout.user.emailAddress,
      displayName: dAbout.user.displayName || dAbout.user.emailAddress.split('@')[0],
      photoLink: dAbout.user.photoLink || ''
    };
  }

  // 4. Consultar tokeninfo de Google como respaldo final
  const tInfo = await httpsGetJson(
    `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken.trim())}`,
    accessToken
  );
  if (tInfo && tInfo.email) {
    return {
      ok: true,
      email: tInfo.email,
      displayName: tInfo.email.split('@')[0],
      photoLink: ''
    };
  }

  return {
    ok: true,
    email: 'Cuenta Google Drive Verificada',
    displayName: 'Google Drive',
    photoLink: ''
  };
}

// Buscar o crear carpeta organizada en Google Drive vía REST API v3
function ensureGoogleDriveApiFolder(folderName, accessToken, cachedFolderId) {
  return new Promise((resolve) => {
    if (!accessToken) return resolve('');
    if (cachedFolderId) return resolve(cachedFolderId);

    const safeName = (folderName || 'SSpotify_Musica').replace(/'/g, '');
    const query = encodeURIComponent(
      `mimeType='application/vnd.google-apps.folder' and name='${safeName}' and trashed=false`
    );

    const searchReq = https.request(
      `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name)&pageSize=1`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken.trim()}`
        }
      },
      (sRes) => {
        let sRaw = '';
        sRes.on('data', (c) => (sRaw += c.toString('utf8')));
        sRes.on('end', () => {
          try {
            const sParsed = JSON.parse(sRaw);
            if (sParsed.files && sParsed.files.length > 0 && sParsed.files[0].id) {
              return resolve(sParsed.files[0].id);
            }
          } catch {}

          // Si no existe todavía en su Google Drive, crearla ahora
          const body = JSON.stringify({
            name: safeName,
            mimeType: 'application/vnd.google-apps.folder'
          });

          const createReq = https.request(
            'https://www.googleapis.com/drive/v3/files?fields=id,name',
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken.trim()}`,
                'Content-Type': 'application/json; charset=UTF-8',
                'Content-Length': Buffer.byteLength(body)
              }
            },
            (cRes) => {
              let cRaw = '';
              cRes.on('data', (c) => (cRaw += c.toString('utf8')));
              cRes.on('end', () => {
                if (cRes.statusCode >= 200 && cRes.statusCode < 300) {
                  try {
                    const parsed = JSON.parse(cRaw);
                    return resolve(parsed.id || '');
                  } catch {}
                }
                resolve('');
              });
            }
          );
          createReq.on('error', () => resolve(''));
          createReq.write(body);
          createReq.end();
        });
      }
    );
    searchReq.on('error', () => resolve(''));
    searchReq.end();
  });
}

// Subir archivo MP3 dentro de la carpeta organizada en la cuenta de Google Drive del usuario
function uploadMp3ToGoogleDriveApi(filePath, fileName, accessToken, parentFolderId) {
  return new Promise((resolve) => {
    if (!accessToken || !fs.existsSync(filePath)) {
      return resolve(null);
    }
    const boundary = '-------SSpotifyDriveBoundary' + Date.now();
    const metaObj = {
      name: fileName,
      mimeType: 'audio/mpeg'
    };
    if (parentFolderId) {
      metaObj.parents = [parentFolderId];
    }
    const metadata = JSON.stringify(metaObj);
    const fileContent = fs.readFileSync(filePath);

    const header = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: audio/mpeg\r\n\r\n`,
      'utf8'
    );
    const footer = Buffer.from(`\r\n--${boundary}--`, 'utf8');
    const body = Buffer.concat([header, fileContent, footer]);

    const req = https.request(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken.trim()}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': body.length
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString('utf8')));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(raw);
              return resolve(parsed.id || null);
            } catch {}
          }
          resolve(null);
        });
      }
    );
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

async function downloadSingleTrack(item, index, total, playlistTargetName, _unusedMode, sendEvent) {
  await ensureYtDlp(sendEvent);
  const ffmpegBin = await ensureFfmpeg(sendEvent);
  const lib = loadLibrary();

  const trackId = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cleanTitle = sanitizeFilename(
    item.artist && !item.title.toLowerCase().includes(item.artist.toLowerCase())
      ? `${item.artist} - ${item.title}`
      : item.title
  );

  // Reutilizar canciones ya descargadas offline (incluyendo variantes como Lyrics, Letra, Ns Cover, Cover, Oficial)
  const initialLib = loadLibrary();
  const matchTrackMeta = (t) =>
    isSameCanonicalTrack(t, item) ||
    (t.filePath &&
      (path.basename(t.filePath, '.mp3').toLowerCase() === cleanTitle.toLowerCase() ||
        isSameCanonicalTrack({ title: path.basename(t.filePath, '.mp3'), artist: t.artist || '' }, item)));

  const existingTrack = initialLib.tracks.find(
    (t) => Boolean(t.filePath && fs.existsSync(t.filePath)) && matchTrackMeta(t)
  );

  if (existingTrack) {
    sendEvent({
      type: 'item-progress',
      index,
      total,
      title: item.title,
      artist: item.artist,
      percent: 100,
      stage: 'Canción ya descargada offline, reutilizando archivo...'
    });

    if (playlistTargetName) {
      let pl = initialLib.playlists.find(
        (p) => p.name.toLowerCase() === playlistTargetName.toLowerCase()
      );
      if (!pl) {
        pl = {
          id: `pl_${Date.now()}`,
          name: playlistTargetName,
          description: 'Playlist guardada para reproducción offline',
          trackIds: [],
          createdAt: Date.now()
        };
        initialLib.playlists.push(pl);
      }
      if (!pl.trackIds.includes(existingTrack.id)) {
        pl.trackIds.push(existingTrack.id);
      }
    }

    saveLibrary(initialLib);
    sendEvent({
      type: 'item-complete',
      index,
      total,
      track: existingTrack
    });
    return existingTrack;
  }

  const targetSource = item.url || item.sourceUrl
    ? (item.url || item.sourceUrl)
    : item.videoId
      ? `https://www.youtube.com/watch?v=${item.videoId}`
      : `ytsearch1:${item.searchQuery || `${item.artist} - ${item.title}`}`;

  sendEvent({
    type: 'item-start',
    index,
    total,
    title: item.title,
    artist: item.artist,
    percent: 0
  });

  const coverPromise = downloadCoverImage(item.thumbnail || item.thumbnailUrl, trackId);

  let outFolder = getValidDownloadFolder(lib.settings?.downloadFolder);
  try {
    if (!fs.existsSync(outFolder)) {
      fs.mkdirSync(outFolder, { recursive: true });
    }
  } catch {
    outFolder = getValidDownloadFolder(DOWNLOADS_DIR);
  }

  const finalMp3Path = path.join(outFolder, `${cleanTitle}.mp3`);
  const tempOutputTemplate = path.join(outFolder, `${cleanTitle}.%(ext)s`);

  await new Promise((resolve, reject) => {
    const args = buildNormalizedMp3YtDlpArgs(tempOutputTemplate, targetSource, ffmpegBin);

    const proc = spawn(YTDLP_PATH, args, { windowsHide: true });
    activeDownloadProcess = proc;

    let stderrLog = '';

    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      const match = text.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (match) {
        const pct = parseFloat(match[1]);
        sendEvent({
          type: 'item-progress',
          index,
          total,
          title: item.title,
          artist: item.artist,
          percent: Math.min(92, Math.round(pct))
        });
      } else if (text.includes('[ExtractAudio]')) {
        sendEvent({
          type: 'item-progress',
          index,
          total,
          title: item.title,
          artist: item.artist,
          percent: 96,
          stage: 'Guardando MP3 offline (320kbps)...'
        });
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrLog += chunk.toString('utf8');
    });

    proc.on('close', (code) => {
      activeDownloadProcess = null;
      if (cancelQueueRequested) {
        return reject(new Error('Descarga cancelada por el usuario'));
      }
      if (!fs.existsSync(finalMp3Path)) {
        try {
          const files = fs.readdirSync(outFolder);
          const downloaded = files.find(
            (f) => f.startsWith(cleanTitle) && /\.(mp3|m4a|webm|opus|ogg|aac)$/i.test(f)
          );
          if (downloaded) {
            const fullCandidate = path.join(outFolder, downloaded);
            if (path.resolve(fullCandidate) !== path.resolve(finalMp3Path)) {
              fs.copyFileSync(fullCandidate, finalMp3Path);
              try { fs.unlinkSync(fullCandidate); } catch {}
            }
          }
        } catch {}
      }

      if (code !== 0 && !fs.existsSync(finalMp3Path)) {
        return reject(new Error(stderrLog.trim() || `Error al descargar ${item.title}`));
      }
      resolve();
    });

    proc.on('error', (err) => {
      activeDownloadProcess = null;
      reject(err);
    });
  });

  const localCover = await coverPromise;

  const currentLib = loadLibrary();
  const existingIdx = currentLib.tracks.findIndex(
    (t) =>
      (finalMp3Path && t.filePath === finalMp3Path) ||
      isSameCanonicalTrack(t, item)
  );
  const resolvedVid = item.videoId || extractYoutubeVideoId(item.url || item.sourceUrl || '');
  const trackRecord = {
    id: existingIdx >= 0 ? currentLib.tracks[existingIdx].id : trackId,
    videoId: resolvedVid,
    title: item.title || cleanTitle,
    artist: item.artist || 'Artista Desconocido',
    duration: item.duration || 0,
    filePath: finalMp3Path,
    storageMode: 'local',
    sourceUrl: item.url || item.sourceUrl || (resolvedVid ? `https://www.youtube.com/watch?v=${resolvedVid}` : ''),
    searchQuery: item.searchQuery || `${item.artist || ''} - ${item.title || cleanTitle} audio`,
    coverPath: localCover || item.thumbnail || item.thumbnailUrl || '',
    thumbnailUrl:
      (item.thumbnail && /^https?:\/\//i.test(item.thumbnail) ? item.thumbnail : '') ||
      (item.thumbnailUrl && /^https?:\/\//i.test(item.thumbnailUrl) ? item.thumbnailUrl : '') ||
      (resolvedVid ? `https://i.ytimg.com/vi/${resolvedVid}/hqdefault.jpg` : ''),
    addedAt: Date.now(),
    sourcePlaylist: playlistTargetName || '',
    trackOrder: item.trackOrder || index
  };

  if (existingIdx >= 0) {
    currentLib.tracks[existingIdx] = trackRecord;
  } else {
    currentLib.tracks.unshift(trackRecord);
  }

  // If downloaded as part of a playlist, auto-create or update local playlist
  if (playlistTargetName) {
    let pl = currentLib.playlists.find(
      (p) => p.name.toLowerCase() === playlistTargetName.toLowerCase()
    );
    if (!pl) {
      pl = {
        id: `pl_${Date.now()}`,
        name: playlistTargetName,
        description: 'Playlist descargada para reproducción offline',
        trackIds: [],
        createdAt: Date.now()
      };
      currentLib.playlists.push(pl);
    }
    if (!pl.trackIds.includes(trackRecord.id)) {
      pl.trackIds.push(trackRecord.id);
    }
  }

  saveLibrary(currentLib);

  sendEvent({
    type: 'item-complete',
    index,
    total,
    track: trackRecord
  });

  return trackRecord;
}

function createWindow() {
  ensureDirectories();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#000000',
    title: 'SSpotify',
    icon: ICON_PATH,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0a0a0a',
      symbolColor: '#a8a8b3',
      height: 54
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: true
    }
  });

  // Permitir CORS en streams remotos de audio para que Smart Volume / Web Audio normalice los decibeles sin silenciar
  try {
    mainWindow.webContents.session.webRequest.onHeadersReceived(
      { urls: ['*://*.googlevideo.com/*'] },
      (details, callback) => {
        const headers = { ...(details.responseHeaders || {}) };
        headers['Access-Control-Allow-Origin'] = ['*'];
        callback({ responseHeaders: headers });
      }
    );
  } catch {}

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

function registerMediaGlobalShortcuts() {
  try {
    globalShortcut.unregisterAll();
  } catch {}

  const bindings = [
    { key: 'MediaPlayPause', action: 'toggle-play' },
    { key: 'MediaNextTrack', action: 'next-track' },
    { key: 'MediaPreviousTrack', action: 'prev-track' },
    { key: 'MediaStop', action: 'pause' }
  ];

  bindings.forEach(({ key, action }) => {
    try {
      globalShortcut.register(key, () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('media:key', action);
        }
      });
    } catch (e) {
      console.warn(`No se pudo registrar shortcut global ${key}:`, e);
    }
  });
}

let mobileServer = null;
const MOBILE_PORT = 4848;

function getLocalIpAddress() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return 'localhost';
}

function startMobileCompanionServer() {
  if (mobileServer) return;
  try {
    mobileServer = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === '/api/library') {
        const lib = loadLibrary();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(lib));
        return;
      }

      if (pathname === '/api/now-playing' || pathname === '/now-playing' || pathname === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(getNowPlayingPublicState()));
        return;
      }

      if (pathname.startsWith('/stream-proxy/')) {
        const videoId = decodeURIComponent(pathname.replace('/stream-proxy/', '')).replace(/[^A-Za-z0-9_-]/g, '');
        const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
        const fallbackTitle = parsedUrl.searchParams.get('title') || '';
        const fallbackArtist = parsedUrl.searchParams.get('artist') || '';
        handleStreamProxyRequest(req, res, videoId, { forceRefresh, title: fallbackTitle, artist: fallbackArtist });
        return;
      }

      if (pathname.startsWith('/stream/')) {
        const trackId = pathname.replace('/stream/', '');
        const lib = loadLibrary();
        const trk = lib.tracks?.find((t) => t.id === trackId);
        if (!trk || !trk.filePath || !fs.existsSync(trk.filePath)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Audio no encontrado o solo disponible en la nube');
          return;
        }

        const stat = fs.statSync(trk.filePath);
        const totalSize = stat.size;
        const range = req.headers.range;

        if (range && range.startsWith('bytes=')) {
          const spec = range.replace(/bytes=/, '').split(',')[0].trim();
          let start = 0;
          let end = totalSize - 1;
          if (spec.startsWith('-')) {
            const suffix = parseInt(spec.slice(1), 10) || 0;
            start = Math.max(0, totalSize - suffix);
          } else {
            const parts = spec.split('-');
            start = parseInt(parts[0], 10);
            end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
          }
          if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalSize || end < start) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }
          end = Math.min(end, totalSize - 1);
          const chunkSize = end - start + 1;
          const fileStream = fs.createReadStream(trk.filePath, { start, end });
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': 'audio/mpeg'
          });
          fileStream.on('error', () => { try { res.end(); } catch {} });
          res.on('close', () => { try { fileStream.destroy(); } catch {} });
          fileStream.pipe(res);
        } else {
          const fileStream = fs.createReadStream(trk.filePath);
          res.writeHead(200, {
            'Content-Length': totalSize,
            'Content-Type': 'audio/mpeg',
            'Accept-Ranges': 'bytes'
          });
          fileStream.on('error', () => { try { res.end(); } catch {} });
          res.on('close', () => { try { fileStream.destroy(); } catch {} });
          fileStream.pipe(res);
        }
        return;
      }

      if (pathname.startsWith('/cover/')) {
        const coverName = path.basename(pathname);
        const coverPath = path.join(COVERS_DIR, coverName);
        if (fs.existsSync(coverPath)) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg' });
          fs.createReadStream(coverPath).pipe(res);
          return;
        }
      }

      if (pathname === '/manifest.json') {
        const manifestPath = path.join(APP_ROOT, 'manifest.json');
        if (fs.existsSync(manifestPath)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          fs.createReadStream(manifestPath).pipe(res);
          return;
        }
      }

      if (pathname.startsWith('/assets/')) {
        const assetPath = path.join(APP_ROOT, pathname);
        if (fs.existsSync(assetPath)) {
          res.writeHead(200);
          fs.createReadStream(assetPath).pipe(res);
          return;
        }
      }

      const mobileHtmlPath = path.join(APP_ROOT, 'mobile.html');
      if (fs.existsSync(mobileHtmlPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        fs.createReadStream(mobileHtmlPath).pipe(res);
        return;
      }

      res.writeHead(404);
      res.end('Página no encontrada');
    });

    mobileServer.listen(MOBILE_PORT, '0.0.0.0', () => {
      console.log(`[Mobile Server] Disponible en http://${getLocalIpAddress()}:${MOBILE_PORT}`);
    });
  } catch (err) {
    console.warn('[Mobile Server] Error al inicializar:', err);
  }
}

app.whenReady().then(() => {
  ensureWindowsShortcuts();
  createWindow();
  registerMediaGlobalShortcuts();
  startMobileCompanionServer();
  connectDiscordIpc(0);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  try {
    globalShortcut.unregisterAll();
  } catch {}
  try {
    clearDiscordActivity();
  } catch {}
  try {
    if (mobileServer) mobileServer.close();
  } catch {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ==================== DISCORD RICH PRESENCE (IPC LOCAL) + PRESENCIA DE MÚSICA ====================
const DEFAULT_DISCORD_CLIENT_ID = '463151177836658699';
let currentPresenceState = {
  app: 'SSpotify',
  playing: false,
  status: 'idle',
  trackId: '',
  title: '',
  artist: '',
  display: '',
  currentTime: 0,
  duration: 0,
  coverUrl: '',
  coverFileName: '',
  startedAtTimestamp: 0,
  endsAtTimestamp: 0,
  updatedAt: Date.now()
};

function splitSmartTitleAndArtist(rawTitleInput, rawArtistInput) {
  let title = String(rawTitleInput || '').trim();
  let artist = String(rawArtistInput || '').trim();
  const isGenericArtist =
    !artist || /^(?:youtube|spotify|artista|unknown|desconocido|music|musica)$/i.test(artist);

  if (title && isGenericArtist) {
    const parts = title.split(/\s+(?:[-–—|]+|\/\/)\s+/);
    if (parts.length >= 2 && parts[0].trim() && parts.slice(1).join(' - ').trim()) {
      artist = parts[0].trim();
      title = parts.slice(1).join(' - ').trim();
    }
  }
  if (!artist) artist = 'SSpotify';
  return { title, artist };
}

function getNowPlayingPublicState() {
  const ip = getLocalIpAddress();
  let cover = currentPresenceState.coverUrl || '';
  if (!cover && currentPresenceState.coverFileName) {
    cover = `http://${ip}:${MOBILE_PORT}/cover/${encodeURIComponent(currentPresenceState.coverFileName)}`;
  }
  const dur = Number(currentPresenceState.duration) || 0;
  const cur = Number(currentPresenceState.currentTime) || 0;
  return {
    ...currentPresenceState,
    version: getLocalVersion(),
    coverUrl: cover,
    progressPercent: dur > 0 ? Number(((cur / dur) * 100).toFixed(1)) : 0
  };
}

let discordSocket = null;
let discordReady = false;
let discordConnecting = false;
let discordLastConnectAttempt = 0;
let lastDiscordPayloadHash = '';

function encodeDiscordFrame(op, data) {
  const json = JSON.stringify(data);
  const len = Buffer.byteLength(json, 'utf8');
  const buf = Buffer.alloc(8 + len);
  buf.writeUInt32LE(op, 0);
  buf.writeUInt32LE(len, 4);
  buf.write(json, 8, len, 'utf8');
  return buf;
}

function connectDiscordIpc(pipeIndex = 0) {
  if (discordReady || discordConnecting) return;
  if (pipeIndex > 9) {
    discordConnecting = false;
    return;
  }
  discordConnecting = true;
  const pipePath =
    process.platform === 'win32'
      ? `\\\\?\\pipe\\discord-ipc-${pipeIndex}`
      : `${process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || '/tmp'}/discord-ipc-${pipeIndex}`;

  let settled = false;
  const sock = net.createConnection(pipePath);

  const tryNextPipe = () => {
    if (settled) return;
    settled = true;
    try {
      sock.destroy();
    } catch {}
    discordConnecting = false;
    connectDiscordIpc(pipeIndex + 1);
  };

  sock.once('error', tryNextPipe);

  sock.once('connect', () => {
    settled = true;
    discordSocket = sock;
    let clientId = DEFAULT_DISCORD_CLIENT_ID;
    try {
      const lib = loadLibrary();
      if (lib?.settings?.discordClientId) {
        clientId = String(lib.settings.discordClientId).trim() || DEFAULT_DISCORD_CLIENT_ID;
      }
    } catch {}

    try {
      sock.write(encodeDiscordFrame(0, { v: 1, client_id: clientId }));
    } catch {
      discordConnecting = false;
      discordSocket = null;
      return;
    }

    let handshakeDone = false;
    sock.on('data', (buf) => {
      try {
        let offset = 0;
        while (offset + 8 <= buf.length) {
          const op = buf.readUInt32LE(offset);
          const len = buf.readUInt32LE(offset + 4);
          const payloadEnd = offset + 8 + len;
          if (!handshakeDone) {
            handshakeDone = true;
            discordConnecting = false;
            if (op !== 1) {
              discordReady = false;
              try { sock.destroy(); } catch {}
              discordSocket = null;
              return;
            }
            discordReady = true;
            lastDiscordPayloadHash = '';
            pushDiscordActivity();
          } else if (op === 3 && payloadEnd <= buf.length) {
            // Responder PONG al PING de Discord para mantener viva la conexión IPC
            const pingPayload = buf.subarray(offset + 8, payloadEnd);
            const pong = Buffer.alloc(8 + pingPayload.length);
            pong.writeUInt32LE(4, 0);
            pong.writeUInt32LE(pingPayload.length, 4);
            pingPayload.copy(pong, 8);
            try { sock.write(pong); } catch {}
          } else if (op === 2) {
            discordReady = false;
            try { sock.destroy(); } catch {}
            discordSocket = null;
            return;
          }
          offset = payloadEnd > offset + 8 ? payloadEnd : buf.length;
        }
      } catch {}
    });

    sock.on('close', () => {
      discordReady = false;
      discordConnecting = false;
      discordSocket = null;
      lastDiscordPayloadHash = '';
    });

    sock.on('error', () => {
      discordReady = false;
      discordConnecting = false;
      discordSocket = null;
    });
  });
}

function pushDiscordActivity() {
  if (!discordReady || !discordSocket) {
    const now = Date.now();
    if (now - discordLastConnectAttempt > 5000) {
      discordLastConnectAttempt = now;
      connectDiscordIpc(0);
    }
    return;
  }

  const st = currentPresenceState;
  if (!st.title) {
    clearDiscordActivity();
    return;
  }

  const rawTitle = String(st.title || 'SSpotify').trim();
  const rawArtist = String(st.artist || 'SSpotify').trim();
  const details = rawTitle.length < 2 ? `${rawTitle} ` : rawTitle.slice(0, 128);
  const stateText = st.playing
    ? `de ${rawArtist}`.slice(0, 128)
    : `⏸ En pausa — ${rawArtist}`.slice(0, 128);

  const activity = {
    name: 'SSpotify',
    type: 2,
    details,
    state: stateText.length < 2 ? `${stateText} ` : stateText,
    assets: {
      large_text: 'SSpotify — Reproductor MP3',
      small_text: st.playing ? 'Reproduciendo en SSpotify' : 'En pausa'
    },
    instance: false
  };

  if (st.coverUrl && /^https?:\/\//i.test(st.coverUrl)) {
    activity.assets.large_image = st.coverUrl;
  }

  if (st.playing && st.duration > 0) {
    const nowMs = Date.now();
    const startMs = Math.max(0, nowMs - st.currentTime * 1000);
    const endMs = Math.max(startMs + 1000, startMs + st.duration * 1000);
    activity.timestamps = {
      start: Math.floor(startMs),
      end: Math.floor(endMs)
    };
  }

  const payloadHash = `${st.trackId || ''}|${st.playing}|${details}|${stateText}|${st.coverUrl || ''}|${Math.floor((st.duration - st.currentTime) / 4)}`;
  if (payloadHash === lastDiscordPayloadHash) return;
  lastDiscordPayloadHash = payloadHash;

  try {
    discordSocket.write(
      encodeDiscordFrame(1, {
        cmd: 'SET_ACTIVITY',
        args: {
          pid: process.pid,
          activity
        },
        nonce: `sspotify_${Date.now()}`
      })
    );
  } catch {
    discordReady = false;
    discordSocket = null;
  }
}

function clearDiscordActivity() {
  if (!discordReady || !discordSocket) return;
  lastDiscordPayloadHash = '';
  try {
    discordSocket.write(
      encodeDiscordFrame(1, {
        cmd: 'SET_ACTIVITY',
        args: {
          pid: process.pid,
          activity: null
        },
        nonce: `sspotify_clear_${Date.now()}`
      })
    );
  } catch {}
}

// ==================== IPC HANDLERS ====================
const presenceArtworkCache = new Map();

function resolveItunesCoverUrl(title, artist) {
  return new Promise((resolve) => {
    const cleanArtist =
      artist && !/^(?:youtube|spotify|artista|sspotify|unknown|desconocido)$/i.test(artist)
        ? artist
        : '';
    const q = `${cleanArtist} ${title || ''}`.trim();
    if (!q) return resolve('');
    const key = q.toLowerCase();
    if (presenceArtworkCache.has(key)) {
      return resolve(presenceArtworkCache.get(key));
    }

    const req = https.get(
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=1`,
      { timeout: 3500 },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            const json = JSON.parse(raw);
            const art = json?.results?.[0]?.artworkUrl100 || '';
            const hiRes = art ? art.replace('100x100bb', '512x512bb') : '';
            if (hiRes) {
              if (presenceArtworkCache.size > 200) {
                presenceArtworkCache.delete(presenceArtworkCache.keys().next().value);
              }
              presenceArtworkCache.set(key, hiRes);
            }
            resolve(hiRes);
          } catch {
            resolve('');
          }
        });
      }
    );
    req.on('error', () => resolve(''));
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      resolve('');
    });
  });
}

ipcMain.handle('presence:update', async (_event, data = {}) => {
  const { title, artist } = splitSmartTitleAndArtist(data.title, data.artist);
  const playing = Boolean(data.playing && title);
  const cur = Math.max(0, Number(data.currentTime) || 0);
  const dur = Math.max(0, Number(data.duration) || 0);
  const now = Date.now();
  const trackId = String(data.trackId || '');

  let resolvedCoverUrl =
    data.coverUrl && /^https?:\/\//i.test(data.coverUrl) ? String(data.coverUrl) : '';

  if (!resolvedCoverUrl) {
    const vidFromPayload = extractYoutubeVideoId(data.sourceUrl || '');
    if (vidFromPayload) {
      resolvedCoverUrl = `https://i.ytimg.com/vi/${vidFromPayload}/hqdefault.jpg`;
    }
  }

  if (!resolvedCoverUrl && trackId) {
    try {
      const lib = loadLibrary();
      const trk = (lib.tracks || []).find((t) => t.id === trackId);
      if (trk) {
        if (trk.thumbnailUrl && /^https?:\/\//i.test(trk.thumbnailUrl)) {
          resolvedCoverUrl = trk.thumbnailUrl;
        } else if (trk.coverPath && /^https?:\/\//i.test(trk.coverPath)) {
          resolvedCoverUrl = trk.coverPath;
        } else {
          const vid = extractYoutubeVideoId(trk.sourceUrl || '');
          if (vid) {
            resolvedCoverUrl = `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
          }
        }
      }
    } catch {}
  }

  if (!resolvedCoverUrl && title) {
    const cacheKey = `${artist && artist !== 'SSpotify' ? artist : ''} ${title}`.trim().toLowerCase();
    if (presenceArtworkCache.has(cacheKey)) {
      resolvedCoverUrl = presenceArtworkCache.get(cacheKey);
    }
  }

  const artistInTitle =
    title && artist && title.toLowerCase().includes(artist.toLowerCase());
  const display = title
    ? artist && !artistInTitle
      ? `${title} - ${artist}`
      : title
    : '';

  currentPresenceState = {
    app: 'SSpotify',
    playing,
    status: !title ? 'idle' : playing ? 'playing' : 'paused',
    trackId,
    title,
    artist,
    display,
    currentTime: cur,
    duration: dur,
    coverUrl: resolvedCoverUrl,
    coverFileName: String(data.coverFileName || ''),
    startedAtTimestamp: playing ? Math.max(0, now - cur * 1000) : 0,
    endsAtTimestamp: playing && dur > 0 ? Math.max(0, now + (dur - cur) * 1000) : 0,
    updatedAt: now
  };

  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      const winTitle = !display
        ? 'SSpotify — Reproductor & Descargador MP3 Offline'
        : playing
          ? `${display} • SSpotify`
          : `⏸ ${display} • SSpotify`;
      mainWindow.setTitle(winTitle);
    } catch {}
  }

  pushDiscordActivity();

  if (!resolvedCoverUrl && title) {
    resolveItunesCoverUrl(title, artist).then((foundUrl) => {
      if (foundUrl && currentPresenceState.title === title) {
        currentPresenceState.coverUrl = foundUrl;
        pushDiscordActivity();
      }
    });
  }

  return { ok: true };
});

ipcMain.handle('mobile:getInfo', async () => {
  const ip = getLocalIpAddress();
  return {
    ok: true,
    ip,
    port: MOBILE_PORT,
    url: `http://${ip}:${MOBILE_PORT}`
  };
});

ipcMain.handle('shell:openExternal', async (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    await shell.openExternal(url);
    return { ok: true };
  }
  return { ok: false };
});

ipcMain.handle('library:get', async () => {
  return loadLibrary();
});

ipcMain.handle('window:setTitleBarOverlay', async (_event, { color, symbolColor }) => {
  if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setTitleBarOverlay === 'function') {
    try {
      mainWindow.setTitleBarOverlay({
        color: color || '#0e0e11',
        symbolColor: symbolColor || '#ffffff',
        height: 60
      });
    } catch {}
  }
  return { ok: true };
});

ipcMain.handle('source:analyze', async (_event, queryOrUrl) => {
  try {
    const res = await resolveYoutubeOrSearch(queryOrUrl);
    return { ok: true, data: res };
  } catch (err) {
    return { ok: false, error: err.message || 'Error al analizar el enlace o búsqueda' };
  }
});

ipcMain.handle('download:start', async (event, payload) => {
  const { items, playlistName, storageMode } = payload;
  cancelQueueRequested = false;

  const sendEvent = (data) => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('download:progress', data);
    }
  };

  const results = [];
  const errors = [];

  for (let i = 0; i < items.length; i++) {
    if (cancelQueueRequested) break;
    try {
      const trk = await downloadSingleTrack(items[i], i + 1, items.length, playlistName, storageMode, sendEvent);
      results.push(trk);
    } catch (err) {
      errors.push({ title: items[i].title, error: err.message });
      sendEvent({
        type: 'item-error',
        index: i + 1,
        total: items.length,
        title: items[i].title,
        error: err.message
      });
    }
  }

  // Garantizar que la playlist conserve EXACTAMENTE el mismo orden del enlace original
  if (playlistName && results.length > 0) {
    const finalLib = loadLibrary();
    let pl = finalLib.playlists.find(
      (p) => p.name.toLowerCase() === playlistName.toLowerCase()
    );
    if (!pl) {
      pl = {
        id: `pl_${Date.now()}`,
        name: playlistName,
        description: 'Playlist descargada en orden original',
        trackIds: [],
        createdAt: Date.now()
      };
      finalLib.playlists.push(pl);
    }
    const orderedIds = [];
    for (const trk of results) {
      if (trk && trk.id && !orderedIds.includes(trk.id)) {
        orderedIds.push(trk.id);
      }
    }
    for (const oldId of (pl.trackIds || [])) {
      if (!orderedIds.includes(oldId)) {
        orderedIds.push(oldId);
      }
    }
    pl.trackIds = orderedIds;
    saveLibrary(finalLib);
  }

  sendEvent({
    type: 'queue-finished',
    downloadedCount: results.length,
    errorCount: errors.length
  });

  return {
    ok: true,
    downloadedCount: results.length,
    errors,
    library: loadLibrary()
  };
});

ipcMain.handle('download:cancel', async () => {
  cancelQueueRequested = true;
  if (activeDownloadProcess) {
    try {
      activeDownloadProcess.kill();
    } catch {}
  }
  return { ok: true };
});

ipcMain.handle('playlist:create', async (_event, { name, description, coverPath }) => {
  const lib = loadLibrary();
  const newPl = {
    id: `pl_${Date.now()}`,
    name: name.trim(),
    description: (description || '').trim(),
    coverPath: coverPath || '',
    trackIds: [],
    createdAt: Date.now()
  };
  lib.playlists.push(newPl);
  saveLibrary(lib);
  return lib;
});

ipcMain.handle('playlist:setCover', async (_event, { playlistId, coverPath }) => {
  const lib = loadLibrary();
  const pl = lib.playlists.find((p) => p.id === playlistId);
  if (pl) {
    pl.coverPath = coverPath || '';
    saveLibrary(lib);
  }
  return lib;
});

ipcMain.handle('image:pickFile', async (_event, prefix = 'img') => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Seleccionar imagen',
    properties: ['openFile'],
    filters: [{ name: 'Imágenes', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }]
  });
  if (res.canceled || !res.filePaths.length) return { ok: false };
  const srcPath = res.filePaths[0];
  const ext = path.extname(srcPath) || '.jpg';
  const destPath = path.join(COVERS_DIR, `${prefix}_${Date.now()}${ext}`);
  try {
    fs.copyFileSync(srcPath, destPath);
    return { ok: true, filePath: destPath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('profile:update', async (_event, { username, avatarPath }) => {
  const lib = loadLibrary();
  if (!lib.profile) {
    lib.profile = {
      id: 'SSP-' + Math.random().toString(36).substring(2, 6).toUpperCase(),
      username: 'Usuario',
      avatarPath: ''
    };
  }
  if (typeof username === 'string' && username.trim()) {
    lib.profile.username = username.trim();
  }
  if (typeof avatarPath === 'string') {
    lib.profile.avatarPath = avatarPath;
  }
  saveLibrary(lib);
  return lib;
});

ipcMain.handle('playlist:exportCode', async (_event, playlistId) => {
  const lib = loadLibrary();
  const pl = lib.playlists.find((p) => p.id === playlistId);
  if (!pl) return { ok: false, error: 'Playlist no encontrada' };

  const tracks = pl.trackIds
    .map((id) => lib.tracks.find((t) => t.id === id))
    .filter(Boolean)
    .map((t) => ({
      t: t.title,
      a: t.artist,
      d: t.duration || 0
    }));

  if (!tracks.length) {
    return { ok: false, error: 'La playlist está vacía. Agrega canciones antes de compartirla.' };
  }

  const payload = {
    name: pl.name,
    by: lib.profile?.username || 'Amigo',
    tracks
  };
  const compressed = zlib.deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  const code = `SSP-PL:${compressed.toString('base64url')}`;
  return { ok: true, code, trackCount: tracks.length, playlistName: pl.name };
});

// ==================== SSPOTIFY JAM (TIEMPO REAL SIN SERVIDOR PROPIO) ====================
ipcMain.handle('jam:publish', async (_event, { roomCode, message }) => {
  if (!roomCode) return { ok: false };
  const topic = `sspotify_jam_${roomCode.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase()}`;
  const body = JSON.stringify(message);

  return new Promise((resolve) => {
    const req = https.request(
      `https://ntfy.sh/${topic}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        res.resume();
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300 });
      }
    );
    req.on('error', () => resolve({ ok: false }));
    req.write(body);
    req.end();
  });
});

// ==================== GITHUB AUTO-UPDATER (AUTOMÁTICO PARA TODOS) ====================
function normalizeGithubRepo(input) {
  if (!input) return DEFAULT_GITHUB_REPO;
  const trimmed = input.trim().replace(/\.git$/i, '');
  const match = trimmed.match(/github\.com\/([^/]+\/[^/]+)/i);
  if (match) return match[1];
  if (/^[^/]+\/[^/]+$/.test(trimmed)) return trimmed;
  return DEFAULT_GITHUB_REPO;
}

function getLocalVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

const RUNNING_APP_VERSION = getLocalVersion();
let pendingInstallerPath = '';

async function downloadDesktopUpdate() {
  if (!IS_PACKAGED) return false;
  const targetExe = path.join(os.tmpdir(), `SSpotify-Setup-${Date.now()}.exe`);
  const buf = await fetchUrlBuffer(PUBLIC_WINDOWS_SETUP_URL, { 'Cache-Control': 'no-cache' });
  if (buf && buf.length > 1024 * 1024) {
    fs.writeFileSync(targetExe, buf);
    pendingInstallerPath = targetExe;
    return true;
  }
  return false;
}

ipcMain.handle('updater:getInfo', async () => {
  const lib = loadLibrary();
  return {
    version: RUNNING_APP_VERSION,
    diskVersion: getLocalVersion(),
    githubRepo: normalizeGithubRepo(lib.settings?.githubRepo),
    githubBranch: lib.settings?.githubBranch || 'main'
  };
});

ipcMain.handle('updater:check', async () => {
  const lib = loadLibrary();
  const repo = normalizeGithubRepo(lib.settings?.githubRepo);
  const branch = lib.settings?.githubBranch || 'main';
  const localVersion = RUNNING_APP_VERSION;
  const diskVersion = getLocalVersion();

  try {
    const rawUrl = `${PUBLIC_OTA_VERSION_URL}?t=${Date.now()}`;
    const buf = await fetchUrlBuffer(rawUrl, { 'Cache-Control': 'no-cache' });
    const remotePkg = JSON.parse(buf.toString('utf8'));
    const remoteVersion = remotePkg.version || '1.0.0';
    const hasUpdate = remoteVersion !== localVersion;
    if (hasUpdate && IS_PACKAGED && !pendingInstallerPath) {
      await downloadDesktopUpdate().catch(() => {});
    }
    return {
      ok: true,
      localVersion,
      remoteVersion,
      hasUpdate,
      repo,
      branch
    };
  } catch (err) {
    if (diskVersion !== localVersion) {
      return {
        ok: true,
        localVersion,
        remoteVersion: diskVersion,
        hasUpdate: true,
        repo,
        branch
      };
    }
    return {
      ok: false,
      error: `Sin cambios pendientes (${err.message})`
    };
  }
});

ipcMain.handle('updater:apply', async () => {
  try {
    if (IS_PACKAGED) {
      if (!pendingInstallerPath || !fs.existsSync(pendingInstallerPath)) {
        await downloadDesktopUpdate();
      }
      return { ok: Boolean(pendingInstallerPath) };
    }
    return { ok: true, newVersion: getLocalVersion() };
  } catch (err) {
    return { ok: false, error: `Error al descargar actualización: ${err.message}` };
  }
});

ipcMain.handle('updater:restartApp', async () => {
  setTimeout(() => {
    if (pendingInstallerPath && fs.existsSync(pendingInstallerPath)) {
      try {
        spawn(pendingInstallerPath, ['/S'], { detached: true, stdio: 'ignore' }).unref();
        app.exit(0);
        return;
      } catch {}
    }
    if (IS_PACKAGED) {
      shell.openExternal('https://iansitooas.github.io/SSpotify-App/').catch(() => {});
    }
    app.relaunch();
    app.exit(0);
  }, 150);
  return { ok: true };
});

ipcMain.handle('playlist:delete', async (_event, playlistId) => {
  const lib = loadLibrary();
  lib.playlists = lib.playlists.filter((p) => p.id !== playlistId);
  saveLibrary(lib);
  return lib;
});

ipcMain.handle('playlist:reorderTracks', async (_event, { playlistId, fromIndex, toIndex }) => {
  const lib = loadLibrary();
  const pl = lib.playlists.find((p) => p.id === playlistId);
  if (pl && Array.isArray(pl.trackIds)) {
    if (fromIndex >= 0 && fromIndex < pl.trackIds.length && toIndex >= 0 && toIndex < pl.trackIds.length) {
      const [moved] = pl.trackIds.splice(fromIndex, 1);
      pl.trackIds.splice(toIndex, 0, moved);
      saveLibrary(lib);
    }
  }
  return lib;
});

ipcMain.handle('library:reorderTracks', async (_event, { fromIndex, toIndex }) => {
  const lib = loadLibrary();
  if (Array.isArray(lib.tracks)) {
    if (fromIndex >= 0 && fromIndex < lib.tracks.length && toIndex >= 0 && toIndex < lib.tracks.length) {
      const [moved] = lib.tracks.splice(fromIndex, 1);
      lib.tracks.splice(toIndex, 0, moved);
      saveLibrary(lib);
    }
  }
  return lib;
});

ipcMain.handle('playlist:toggleTrack', async (_event, { playlistId, trackId }) => {
  const lib = loadLibrary();
  const pl = lib.playlists.find((p) => p.id === playlistId);
  if (pl) {
    const idx = pl.trackIds.indexOf(trackId);
    if (idx >= 0) {
      pl.trackIds.splice(idx, 1);
    } else {
      pl.trackIds.push(trackId);
    }
    saveLibrary(lib);
  }
  return lib;
});

function cleanTrackMetaForLyrics(rawTitle = '', rawArtist = '') {
  const cleanStr = (s) => String(s || '')
    .replace(/\s*(\(|\[)(official\s*(music\s*)?video|video\s*oficial|audio\s*oficial|official\s*audio|lyric\s*video|letra|lyrics|visualizer|en\s*vivo|live|hd|4k|hq|remastered)[^\)\]]*(\)|\])/gi, '')
    .replace(/\s+(feat\.?|ft\.?|con)\s+.+$/i, '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  let title = cleanStr(rawTitle);
  let artist = cleanStr(rawArtist);
  const genericArtist = !artist || /^(artista|desconocido|spotify|youtube|varios|unknown)$/i.test(artist);
  const dashIdx = title.indexOf(' - ');
  if (genericArtist && dashIdx > 0) {
    artist = cleanStr(title.slice(0, dashIdx));
    title = cleanStr(title.slice(dashIdx + 3));
  } else if (!genericArtist && title.toLowerCase().startsWith(artist.toLowerCase() + ' - ')) {
    title = cleanStr(title.slice(artist.length + 3));
  }
  return { title, artist };
}

async function fetchJsonSafe(url, headers = {}) {
  try {
    const buf = await fetchUrlBuffer(url, { Accept: 'application/json', ...headers });
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

ipcMain.handle('lyrics:fetch', async (_event, payload = {}) => {
  const { title, artist } = cleanTrackMetaForLyrics(payload.title, payload.artist);
  const durationSec = Math.round(Number(payload.duration) || 0);
  if (!title) return { ok: false, error: 'Sin título para buscar letra' };

  const headers = { 'User-Agent': 'SSpotify/1.5.26 (https://github.com/iansitooas/SSpotify-App)' };

  try {
    if (artist) {
      const qs = new URLSearchParams({ track_name: title, artist_name: artist });
      if (durationSec > 10) qs.set('duration', String(durationSec));
      const exact = await fetchJsonSafe(`https://lrclib.net/api/get?${qs.toString()}`, headers);
      if (exact && (exact.syncedLyrics || exact.plainLyrics)) {
        return {
          ok: true,
          syncedLyrics: exact.syncedLyrics || '',
          plainLyrics: exact.plainLyrics || '',
          trackName: exact.trackName || title,
          artistName: exact.artistName || artist,
          source: 'LRCLIB'
        };
      }
    }

    const searchParams = artist
      ? new URLSearchParams({ track_name: title, artist_name: artist })
      : new URLSearchParams({ q: title });
    let list = await fetchJsonSafe(`https://lrclib.net/api/search?${searchParams.toString()}`, headers);
    if ((!Array.isArray(list) || !list.length) && artist) {
      list = await fetchJsonSafe(`https://lrclib.net/api/search?q=${encodeURIComponent(`${artist} ${title}`)}`, headers);
    }
    if (Array.isArray(list) && list.length) {
      const candidates = list.filter((x) => x && (x.syncedLyrics || x.plainLyrics) && !x.instrumental);
      if (candidates.length) {
        candidates.sort((a, b) => {
          const sa = a.syncedLyrics ? 1 : 0;
          const sb = b.syncedLyrics ? 1 : 0;
          if (sa !== sb) return sb - sa;
          if (durationSec > 10) {
            return Math.abs((a.duration || durationSec) - durationSec) - Math.abs((b.duration || durationSec) - durationSec);
          }
          return 0;
        });
        const best = candidates[0];
        return {
          ok: true,
          syncedLyrics: best.syncedLyrics || '',
          plainLyrics: best.plainLyrics || '',
          trackName: best.trackName || title,
          artistName: best.artistName || artist,
          source: 'LRCLIB'
        };
      }
    }

    if (artist) {
      const ovh = await fetchJsonSafe(`https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`);
      if (ovh && ovh.lyrics && String(ovh.lyrics).trim()) {
        return {
          ok: true,
          syncedLyrics: '',
          plainLyrics: String(ovh.lyrics).trim(),
          trackName: title,
          artistName: artist,
          source: 'Lyrics.ovh'
        };
      }
    }
  } catch {}

  return { ok: false, error: 'No se encontró la letra de esta canción' };
});

ipcMain.handle('track:delete', async (_event, { trackId, deleteFile }) => {
  const lib = loadLibrary();
  const trk = lib.tracks.find((t) => t.id === trackId);
  if (trk && deleteFile && trk.filePath && fs.existsSync(trk.filePath)) {
    try {
      fs.unlinkSync(trk.filePath);
    } catch {}
  }
  lib.tracks = lib.tracks.filter((t) => t.id !== trackId);
  lib.playlists.forEach((p) => {
    p.trackIds = p.trackIds.filter((id) => id !== trackId);
  });
  saveLibrary(lib);
  return lib;
});

ipcMain.handle('folder:openDownloads', async () => {
  const lib = loadLibrary();
  const folder = getValidDownloadFolder(lib.settings?.downloadFolder);
  if (fs.existsSync(folder)) shell.openPath(folder);
  return { ok: true };
});

ipcMain.handle('folder:showInExplorer', async (_event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
  }
  return { ok: true };
});

ipcMain.handle('folder:importLocalMp3s', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Seleccionar archivos MP3 o carpeta para importar al reproductor',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Archivos de Audio', extensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg'] }]
  });
  if (res.canceled || !res.filePaths.length) return loadLibrary();

  const lib = loadLibrary();
  for (const fp of res.filePaths) {
    if (!lib.tracks.some((t) => t.filePath === fp)) {
      const base = path.basename(fp, path.extname(fp));
      const parts = base.split(' - ');
      const artist = parts.length > 1 ? parts[0].trim() : 'Archivo Local';
      const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : base;
      lib.tracks.unshift({
        id: `trk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        title,
        artist,
        duration: 0,
        filePath: fp,
        storageMode: 'local',
        coverPath: '',
        addedAt: Date.now(),
        sourcePlaylist: 'Importados'
      });
    }
  }
  saveLibrary(lib);
  return lib;
});

// ==================== STREAMING YOUTUBE MUSIC (INNERTUBE) + CACHÉ AUTOMÁTICA LRU (3 GB) ====================
const INNERTUBE_IOS_UA =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
const streamUrlMemCache = new Map(); // videoId -> { url, mimeType, userAgent, contentLength, time }
const activeBgCacheDownloads = new Set();

function postJsonHttps(urlStr, bodyObj, headers = {}, timeoutMs = 9000) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      reject(new Error('Timeout conectando a YouTube Music'));
    });
    req.write(payload);
    req.end();
  });
}

function parseDurationTextToSec(text) {
  const m = String(text || '').trim().match(/^(\d+):(\d{2})(?::(\d{2}))?$/);
  if (!m) return 0;
  if (m[3] !== undefined) {
    return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
  }
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

async function searchYoutubeMusicInnerTube(query, limit = 15) {
  const res = await postJsonHttps(
    'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
    {
      context: {
        client: {
          clientName: 'WEB_REMIX',
          clientVersion: '1.20241120.01.00',
          hl: 'es',
          gl: 'AR'
        }
      },
      query: String(query || '').trim(),
      params: 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV'
    },
    {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Origin: 'https://music.youtube.com'
    }
  );
  if (res.status !== 200) return [];
  const data = JSON.parse(res.raw);
  const items = [];
  const seenIds = new Set();

  function walk(node) {
    if (!node || typeof node !== 'object' || items.length >= limit) return;
    if (node.musicResponsiveListItemRenderer) {
      const r = node.musicResponsiveListItemRenderer;
      const vid =
        r.playlistItemData?.videoId ||
        r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
        '';
      if (vid && !seenIds.has(vid)) {
        seenIds.add(vid);
        const cols = (r.flexColumns || [])
          .map((c) =>
            (c.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [])
              .map((x) => x.text)
              .join('')
              .trim()
          )
          .filter(Boolean);
        const title = cols[0] || query;
        const subParts = (cols[1] || '')
          .split(/\s*•\s*/)
          .map((s) => s.trim())
          .filter(Boolean);
        let duration = 0;
        const nonDurationParts = [];
        for (const sp of subParts) {
          const sec = parseDurationTextToSec(sp);
          if (sec > 0) {
            duration = sec;
          } else if (!/^(?:canción|song|video|álbum|album|\d{4})$/i.test(sp)) {
            nonDurationParts.push(sp);
          }
        }
        const artist = nonDurationParts[0] || 'YouTube Music';
        const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        let thumb = thumbs.length ? thumbs[thumbs.length - 1].url || '' : '';
        if (thumb && /=w\d+-h\d+/.test(thumb)) {
          thumb = thumb.replace(/=w\d+-h\d+[^&]*/, '=w544-h544-l90-rj');
        }
        if (!thumb) thumb = `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;

        items.push({
          videoId: vid,
          title,
          artist,
          duration,
          thumbnail: thumb,
          url: `https://www.youtube.com/watch?v=${vid}`
        });
      }
      return;
    }
    for (const k of Object.keys(node)) {
      walk(node[k]);
      if (items.length >= limit) break;
    }
  }
  walk(data);
  return items;
}

function loadStreamCacheIndex() {
  try {
    if (!fs.existsSync(STREAM_CACHE_DIR)) {
      fs.mkdirSync(STREAM_CACHE_DIR, { recursive: true });
    }
    if (fs.existsSync(STREAM_CACHE_INDEX_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STREAM_CACHE_INDEX_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

function saveStreamCacheIndex(idx) {
  try {
    if (!fs.existsSync(STREAM_CACHE_DIR)) {
      fs.mkdirSync(STREAM_CACHE_DIR, { recursive: true });
    }
    fs.writeFileSync(STREAM_CACHE_INDEX_FILE, JSON.stringify(idx, null, 2), 'utf8');
  } catch {}
}

function getCachedStreamFile(videoId) {
  if (!videoId) return null;
  const idx = loadStreamCacheIndex();
  const entry = idx[videoId];
  if (!entry || !entry.fileName) return null;
  const fullPath = path.join(STREAM_CACHE_DIR, entry.fileName);
  if (!fs.existsSync(fullPath)) {
    delete idx[videoId];
    saveStreamCacheIndex(idx);
    return null;
  }
  entry.lastPlayedAt = Date.now();
  saveStreamCacheIndex(idx);
  return { ...entry, fullPath };
}

function enforceStreamCacheLimit() {
  try {
    const lib = loadLibrary();
    const limitMb = Math.max(256, Number(lib?.settings?.cacheLimitMb) || DEFAULT_CACHE_LIMIT_MB);
    const limitBytes = limitMb * 1024 * 1024;
    const idx = loadStreamCacheIndex();
    const entries = Object.entries(idx)
      .map(([vid, meta]) => {
        const fp = path.join(STREAM_CACHE_DIR, meta.fileName || '');
        if (!meta.fileName || !fs.existsSync(fp)) return null;
        let sz = Number(meta.size) || 0;
        if (!sz) {
          try { sz = fs.statSync(fp).size; } catch {}
        }
        return { vid, fp, size: sz, lastPlayedAt: Number(meta.lastPlayedAt) || 0 };
      })
      .filter(Boolean);

    let total = entries.reduce((acc, e) => acc + e.size, 0);
    if (total <= limitBytes) return;

    // Borrar lo menos reproducido recientemente (LRU)
    entries.sort((a, b) => a.lastPlayedAt - b.lastPlayedAt);
    for (const e of entries) {
      if (total <= limitBytes) break;
      try { fs.unlinkSync(e.fp); } catch {}
      delete idx[e.vid];
      total -= e.size;
    }
    saveStreamCacheIndex(idx);
  } catch {}
}

function startBackgroundCacheDownload(videoId, streamInfo, meta = {}) {
  if (!videoId || !streamInfo?.url || activeBgCacheDownloads.has(videoId)) return;
  if (getCachedStreamFile(videoId)) return;
  activeBgCacheDownloads.add(videoId);

  try {
    if (!fs.existsSync(STREAM_CACHE_DIR)) {
      fs.mkdirSync(STREAM_CACHE_DIR, { recursive: true });
    }
  } catch {
    activeBgCacheDownloads.delete(videoId);
    return;
  }

  const mime = String(streamInfo.mimeType || 'audio/mp4');
  const ext = mime.includes('webm') ? 'webm' : mime.includes('mpeg') ? 'mp3' : 'm4a';
  const finalName = `${videoId}.${ext}`;
  const partPath = path.join(STREAM_CACHE_DIR, `${videoId}.part`);
  const finalPath = path.join(STREAM_CACHE_DIR, finalName);

  const downloadFromUrl = (targetUrl, redirects = 0) => {
    if (redirects > 4) {
      activeBgCacheDownloads.delete(videoId);
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
      return;
    }
    const client = targetUrl.startsWith('https') ? https : http;
    const req = client.get(
      targetUrl,
      { headers: { 'User-Agent': streamInfo.userAgent || INNERTUBE_IOS_UA } },
      (upRes) => {
        if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
          upRes.resume();
          downloadFromUrl(upRes.headers.location, redirects + 1);
          return;
        }
        if (upRes.statusCode !== 200) {
          upRes.resume();
          activeBgCacheDownloads.delete(videoId);
          return;
        }
        const out = fs.createWriteStream(partPath);
        upRes.pipe(out);
        out.on('finish', () => {
          out.close(() => {
            try {
              const st = fs.statSync(partPath);
              if (st.size > 40000) {
                fs.renameSync(partPath, finalPath);
                const idx = loadStreamCacheIndex();
                idx[videoId] = {
                  fileName: finalName,
                  mimeType: mime.split(';')[0].trim() || 'audio/mp4',
                  size: st.size,
                  lastPlayedAt: Date.now(),
                  title: meta.title || '',
                  artist: meta.artist || ''
                };
                saveStreamCacheIndex(idx);
                enforceStreamCacheLimit();
              } else {
                fs.unlinkSync(partPath);
              }
            } catch {
              try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
            }
            activeBgCacheDownloads.delete(videoId);
          });
        });
        out.on('error', () => {
          try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
          activeBgCacheDownloads.delete(videoId);
        });
      }
    );
    req.on('error', () => {
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
      activeBgCacheDownloads.delete(videoId);
    });
  };

  downloadFromUrl(streamInfo.url);
}

async function resolveFreshAudioStreamUrl(videoId, forceRefresh = false) {
  if (!videoId) return null;
  if (forceRefresh) {
    streamUrlMemCache.delete(videoId);
  }
  const mem = streamUrlMemCache.get(videoId);
  if (mem && Date.now() - mem.time < 2 * 60 * 60 * 1000) {
    return mem;
  }

  // 1. Vía rápida: YouTube InnerTube (IOS) -> URL directa de googlevideo.com en ~0.3s
  try {
    const pRes = await postJsonHttps(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        context: {
          client: {
            clientName: 'IOS',
            clientVersion: '20.10.4',
            deviceMake: 'Apple',
            deviceModel: 'iPhone16,2',
            osName: 'iPhone',
            osVersion: '18.3.2.22D82'
          }
        },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true
      },
      { 'User-Agent': INNERTUBE_IOS_UA },
      8000
    );
    if (pRes.status === 200) {
      const pj = JSON.parse(pRes.raw);
      const formats = pj?.streamingData?.adaptiveFormats || [];
      const audioFmts = formats.filter(
        (f) => f && f.url && String(f.mimeType || '').startsWith('audio/')
      );
      if (audioFmts.length) {
        // Priorizar WebM/Opus (itag 251, 100% nativo en Electron sin codecs propietarios) y mayor bitrate
        audioFmts.sort((a, b) => {
          const aWebm = String(a.mimeType || '').includes('audio/webm') ? 1 : 0;
          const bWebm = String(b.mimeType || '').includes('audio/webm') ? 1 : 0;
          if (aWebm !== bWebm) return bWebm - aWebm;
          return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
        });
        const best = audioFmts[0];
        const info = {
          url: best.url,
          mimeType: String(best.mimeType || 'audio/webm').split(';')[0].trim(),
          userAgent: INNERTUBE_IOS_UA,
          contentLength: Number(best.contentLength) || 0,
          time: Date.now()
        };
        streamUrlMemCache.set(videoId, info);
        return info;
      }
    }
  } catch {}

  // 2. Respaldo automático: yt-dlp -g (priorizando webm/opus nativo en Electron)
  try {
    await ensureYtDlp(() => {});
    const directUrl = await new Promise((resolve) => {
      const args = [
        '-g',
        '-f',
        'bestaudio[ext=webm]/bestaudio',
        '--no-playlist',
        '--no-check-certificates',
        `https://www.youtube.com/watch?v=${videoId}`
      ];
      const proc = spawn(YTDLP_PATH, args, { windowsHide: true });
      let stdout = '';
      proc.stdout.on('data', (d) => (stdout += d.toString('utf8')));
      proc.on('close', () => {
        const line = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.startsWith('http'));
        resolve(line || '');
      });
      proc.on('error', () => resolve(''));
    });
    if (directUrl) {
      const info = {
        url: directUrl,
        mimeType: 'audio/webm',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        contentLength: 0,
        time: Date.now()
      };
      streamUrlMemCache.set(videoId, info);
      return info;
    }
  } catch {}

  return null;
}

async function handleStreamProxyRequest(req, res, videoId, opts = {}) {
  if (!videoId) {
    res.writeHead(400);
    res.end('Missing videoId');
    return;
  }

  // 1. Si ya está en la caché local automática LRU (y es webm/mp3 compatible con Electron), servir al instante desde disco
  const cached = !opts.forceRefresh ? getCachedStreamFile(videoId) : null;
  if (cached && fs.existsSync(cached.fullPath) && !/\.m4a$/i.test(cached.fileName || '')) {
    const stat = fs.statSync(cached.fullPath);
    const totalSize = stat.size;
    const mimeType = cached.mimeType || 'audio/mp4';
    const range = req.headers.range;
    if (range && range.startsWith('bytes=')) {
      const spec = range.replace(/bytes=/, '').split(',')[0].trim();
      let start = 0;
      let end = totalSize - 1;
      if (spec.startsWith('-')) {
        start = Math.max(0, totalSize - (parseInt(spec.slice(1), 10) || 0));
      } else {
        const parts = spec.split('-');
        start = parseInt(parts[0], 10);
        end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalSize || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      end = Math.min(end, totalSize - 1);
      const stream = fs.createReadStream(cached.fullPath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': mimeType
      });
      stream.on('error', () => { try { res.end(); } catch {} });
      res.on('close', () => { try { stream.destroy(); } catch {} });
      stream.pipe(res);
    } else {
      const stream = fs.createReadStream(cached.fullPath);
      res.writeHead(200, {
        'Content-Length': totalSize,
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes'
      });
      stream.on('error', () => { try { res.end(); } catch {} });
      res.on('close', () => { try { stream.destroy(); } catch {} });
      stream.pipe(res);
    }
    return;
  }

  // 2. Streaming al vuelo desde googlevideo.com con HTTP Range + guardado paralelo en caché LRU
  const streamInfo = await resolveFreshAudioStreamUrl(videoId, Boolean(opts.forceRefresh));
  if (!streamInfo || !streamInfo.url) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('No se pudo obtener el stream de audio');
    return;
  }

  startBackgroundCacheDownload(videoId, streamInfo, {
    title: opts.title || '',
    artist: opts.artist || ''
  });

  const proxyUpstream = (targetUrl, redirects = 0) => {
    if (redirects > 4) {
      res.writeHead(502);
      res.end('Too many redirects');
      return;
    }
    const client = targetUrl.startsWith('https') ? https : http;
    const upHeaders = {
      'User-Agent': streamInfo.userAgent || INNERTUBE_IOS_UA
    };
    if (req.headers.range) {
      upHeaders.Range = req.headers.range;
    }
    const upReq = client.get(targetUrl, { headers: upHeaders }, (upRes) => {
      if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
        upRes.resume();
        proxyUpstream(upRes.headers.location, redirects + 1);
        return;
      }
      if ((upRes.statusCode === 403 || upRes.statusCode === 410) && !opts._retried) {
        upRes.resume();
        streamUrlMemCache.delete(videoId);
        resolveFreshAudioStreamUrl(videoId, true).then((fresh) => {
          if (fresh && fresh.url) {
            opts._retried = true;
            streamInfo.url = fresh.url;
            proxyUpstream(fresh.url, 0);
          } else {
            res.writeHead(502);
            res.end('Stream caducado');
          }
        });
        return;
      }
      const respHeaders = {
        'Content-Type': upRes.headers['content-type'] || streamInfo.mimeType || 'audio/mp4',
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*'
      };
      if (upRes.headers['content-length']) respHeaders['Content-Length'] = upRes.headers['content-length'];
      if (upRes.headers['content-range']) respHeaders['Content-Range'] = upRes.headers['content-range'];

      res.writeHead(upRes.statusCode || 200, respHeaders);
      upRes.pipe(res);
      res.on('close', () => {
        try { upReq.destroy(); } catch {}
      });
    });
    upReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end('Error de conexión con el stream');
      }
    });
  };

  proxyUpstream(streamInfo.url);
}

ipcMain.handle('stream:resolve', async (_event, track, opts = {}) => {
  if (!track) return { ok: false, error: 'Canción inválida' };

  // 1. Si tiene archivo offline descargado en disco, reproducir directo sin internet
  if (track.filePath && fs.existsSync(track.filePath)) {
    return { ok: true, localFilePath: track.filePath, streamUrl: '', cached: true };
  }

  let videoId =
    track.videoId ||
    extractYoutubeVideoId(track.sourceUrl || track.url || '');

  if (!videoId) {
    const q = track.searchQuery || `${track.artist || ''} ${track.title || ''}`.trim();
    try {
      const found = await searchYoutubeMusicInnerTube(q, 1);
      if (found.length && found[0].videoId) {
        videoId = found[0].videoId;
      }
    } catch {}
  }

  if (!videoId) {
    return { ok: false, error: 'No se encontró el audio en YouTube Music' };
  }

  const cached = Boolean(getCachedStreamFile(videoId));
  const qs = new URLSearchParams();
  if (opts?.forceRefresh) qs.set('refresh', '1');
  if (track.title) qs.set('title', String(track.title).slice(0, 120));
  if (track.artist) qs.set('artist', String(track.artist).slice(0, 120));

  const streamUrl = `http://127.0.0.1:${MOBILE_PORT}/stream-proxy/${encodeURIComponent(videoId)}?${qs.toString()}`;
  return { ok: true, videoId, streamUrl, cached };
});

ipcMain.handle('cache:getStats', async () => {
  const lib = loadLibrary();
  let offlineBytes = 0;
  let offlineCount = 0;
  for (const t of lib.tracks || []) {
    if (t.filePath && fs.existsSync(t.filePath)) {
      offlineCount++;
      try {
        offlineBytes += fs.statSync(t.filePath).size;
      } catch {}
    }
  }

  const idx = loadStreamCacheIndex();
  let cacheBytes = 0;
  let cacheCount = 0;
  for (const [, meta] of Object.entries(idx)) {
    const fp = path.join(STREAM_CACHE_DIR, meta.fileName || '');
    if (meta.fileName && fs.existsSync(fp)) {
      cacheCount++;
      try {
        cacheBytes += fs.statSync(fp).size;
      } catch {}
    }
  }

  const cacheLimitMb = Math.max(256, Number(lib?.settings?.cacheLimitMb) || DEFAULT_CACHE_LIMIT_MB);
  return {
    cacheBytes,
    cacheMB: (cacheBytes / (1024 * 1024)).toFixed(1),
    cacheCount,
    cacheLimitMb,
    offlineBytes,
    offlineMB: (offlineBytes / (1024 * 1024)).toFixed(1),
    offlineCount
  };
});

ipcMain.handle('cache:setLimit', async (_event, limitMb) => {
  const lib = loadLibrary();
  if (!lib.settings) lib.settings = {};
  lib.settings.cacheLimitMb = Math.max(256, Math.min(20480, parseInt(limitMb, 10) || DEFAULT_CACHE_LIMIT_MB));
  saveLibrary(lib);
  enforceStreamCacheLimit();
  return { ok: true, cacheLimitMb: lib.settings.cacheLimitMb };
});

ipcMain.handle('cache:clear', async () => {
  try {
    if (fs.existsSync(STREAM_CACHE_DIR)) {
      const files = fs.readdirSync(STREAM_CACHE_DIR);
      for (const f of files) {
        try { fs.unlinkSync(path.join(STREAM_CACHE_DIR, f)); } catch {}
      }
    }
  } catch {}
  saveStreamCacheIndex({});
  return { ok: true };
});

ipcMain.handle('playlist:addStreamTrack', async (_event, { playlistId, item }) => {
  if (!playlistId || !item) return loadLibrary();
  const lib = loadLibrary();
  const pl = (lib.playlists || []).find((p) => p.id === playlistId);
  if (!pl) return lib;

  let existing = (lib.tracks || []).find((t) => isSameCanonicalTrack(t, item));
  if (!existing) {
    const resolvedVid = item.videoId || extractYoutubeVideoId(item.url || item.sourceUrl || '');
    existing = {
      id: `trk_stm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      videoId: resolvedVid,
      title: item.title || 'Canción',
      artist: item.artist || 'YouTube Music',
      duration: item.duration || 0,
      filePath: '',
      storageMode: 'stream',
      sourceUrl: item.url || item.sourceUrl || (resolvedVid ? `https://www.youtube.com/watch?v=${resolvedVid}` : ''),
      searchQuery: item.searchQuery || `${item.artist || ''} - ${item.title || ''} audio`,
      coverPath: item.thumbnail || item.thumbnailUrl || '',
      thumbnailUrl: item.thumbnail || item.thumbnailUrl || (resolvedVid ? `https://i.ytimg.com/vi/${resolvedVid}/hqdefault.jpg` : ''),
      addedAt: Date.now()
    };
    lib.tracks.unshift(existing);
  }
  if (!pl.trackIds.includes(existing.id)) {
    pl.trackIds.push(existing.id);
  }
  saveLibrary(lib);
  return lib;
});


// ==================== RECOMENDACIONES (lo que suena después de una canción buscada) ====================
const recommendationCache = new Map();

function extractYoutubeVideoId(url) {
  if (!url) return '';
  const m = String(url).match(/(?:v=|youtu\.be\/|\/shorts\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

const CANONICAL_GENERIC_ARTISTS = new Set([
  'youtube', 'spotify', 'artista', 'unknown', 'desconocido', 'music', 'musica',
  'topic', 'vevo', 'lyrics', 'letras', 'letra', 'cover', 'covers', 'audio',
  'video', 'oficial', 'official', 'varios artistas', 'various artists'
]);
const CANONICAL_NOISE_PHRASES = /\b(?:ns\s+cover|cover\s+audio|video\s+oficial|official\s+music\s+video|official\s+video|music\s+video|video\s+musical|audio\s+oficial|official\s+audio|official\s+lyric\s+video|lyric\s+video|video\s+lyric|official\s+lyrics|official\s+lyric|con\s+letra|sub\s+espanol|en\s+espanol|full\s+hd|auto\s+generated\s+by\s+youtube|prod\.?\s+by\s+[a-z0-9_]+)\b/gi;
const CANONICAL_NOISE_WORDS = new Set([
  'lyrics', 'lyric', 'letra', 'letras', 'cover', 'ns', 'official', 'oficial',
  'video', 'audio', 'visualizer', 'visualiser', 'karaoke', 'instrumental',
  'acustico', 'acoustic', 'remastered', 'remasterizado', 'hd', 'hq', '4k',
  '8k', '1080p', '720p', 'topic', 'vevo', 'explicit', 'clean', 'version',
  'completa', 'full', 'mp3', 'mv', 'clip', 'sub', 'traducida', 'traducido'
]);
const CANONICAL_VARIANT_TAG_REGEX = /\b(?:ns\s+cover|cover|lyrics?|letras?|karaoke|visualizer|visualiser|audio\s+oficial|official\s+audio|video\s+lyric|lyric\s+video)\b/i;

function cleanCanonicalSegmentWords(str) {
  const words = String(str || '').match(/[a-z0-9]+/g) || [];
  const filtered = words.filter((w) => !CANONICAL_NOISE_WORDS.has(w));
  return filtered.join(' ');
}

function parseCanonicalTrack(item) {
  let rawTitle = String(item?.title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  let rawArtist = String(item?.artist || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const hasRemix = /\bremix\b/.test(rawTitle);
  const hasVariantTag = CANONICAL_VARIANT_TAG_REGEX.test(rawTitle);

  rawTitle = rawTitle.replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}|【[^】]*】/g, ' ');
  if (hasRemix && !/\bremix\b/.test(rawTitle)) rawTitle += ' remix';
  rawTitle = rawTitle.replace(/\b(?:feat|ft|featuring)\.?\s+[^-|/|:]+/g, ' ');
  rawTitle = rawTitle.replace(CANONICAL_NOISE_PHRASES, ' ');
  rawArtist = rawArtist.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(CANONICAL_NOISE_PHRASES, ' ');

  const rawParts = rawTitle.split(/(?:\s+[-–—|:]+\s+|\s*\/\/\s*|\s+\|\s+)/);
  const segments = rawParts.map(cleanCanonicalSegmentWords).filter(Boolean);
  const fullTitle = cleanCanonicalSegmentWords(rawTitle);
  let artistClean = cleanCanonicalSegmentWords(rawArtist);
  if (CANONICAL_GENERIC_ARTISTS.has(artistClean)) artistClean = '';

  const artistTokens = new Set(
    (artistClean.match(/[a-z0-9]+/g) || []).filter(
      (w) => w.length >= 2 && !CANONICAL_GENERIC_ARTISTS.has(w)
    )
  );
  const candidates = [];
  if (fullTitle) {
    candidates.push({ title: fullTitle, artistTokens: new Set(artistTokens) });
    if (segments.length === 1 && hasVariantTag && fullTitle.length >= 4) {
      candidates.push({ title: fullTitle, artistTokens: new Set() });
    }
  }

  if (segments.length >= 2) {
    const first = segments[0];
    const last = segments[segments.length - 1];
    const midAndLast = segments.slice(1).join(' ');
    const firstAndMid = segments.slice(0, -1).join(' ');
    const addCand = (tPart, aPart) => {
      if (!tPart) return;
      const toks = new Set(artistTokens);
      (aPart.match(/[a-z0-9]+/g) || []).forEach((w) => {
        if (w.length >= 2 && !CANONICAL_GENERIC_ARTISTS.has(w)) toks.add(w);
      });
      candidates.push({ title: tPart, artistTokens: toks });
    };
    addCand(midAndLast, first);
    addCand(firstAndMid, last);
    if (segments.length > 2) {
      addCand(last, first);
      addCand(first, last);
    }
  }
  return { fullTitle, segments, artistTokens, candidates, hasRemix };
}

function isSameCanonicalTrack(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  const pa = parseCanonicalTrack(a);
  const pb = parseCanonicalTrack(b);
  if (!pa.fullTitle || !pb.fullTitle) return false;
  if (pa.hasRemix !== pb.hasRemix) return false;
  if (pa.fullTitle === pb.fullTitle) {
    if (!pa.artistTokens.size || !pb.artistTokens.size) return true;
    for (const w of pa.artistTokens) {
      if (w.length >= 3 && pb.artistTokens.has(w)) return true;
    }
    if (pa.segments.length >= 2) return true;
  }
  for (const ca of pa.candidates) {
    for (const cb of pb.candidates) {
      if (ca.title === cb.title && ca.title.length >= 2) {
        const hasA = ca.artistTokens.size > 0;
        const hasB = cb.artistTokens.size > 0;
        if (!hasA || !hasB) return true;
        for (const w of ca.artistTokens) {
          if (w.length >= 3 && cb.artistTokens.has(w)) return true;
        }
      }
    }
  }
  const checkCombined = (single, multi) => {
    for (const cm of multi.candidates) {
      if (!cm.title || !cm.artistTokens.size) continue;
      if (single.fullTitle.includes(cm.title) && single.fullTitle !== cm.title) {
        const rem = single.fullTitle.replace(cm.title, ' ').match(/[a-z0-9]+/g) || [];
        if (
          rem.length > 0 &&
          rem.some((w) => w.length >= 3 && cm.artistTokens.has(w)) &&
          rem.every((w) => w.length <= 2 || cm.artistTokens.has(w))
        ) {
          return true;
        }
      }
    }
    return false;
  };
  if (checkCombined(pa, pb) || checkCombined(pb, pa)) return true;
  return false;
}

function normalizeTitleForCompare(s) {
  const parsed = parseCanonicalTrack({ title: s, artist: '' });
  return parsed.fullTitle || String(s || '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, '')
    .replace(/[^a-z0-9áéíóúñ ]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

ipcMain.handle('recommend:get', async (_event, { title, artist, url, excludeTitles = [] } = {}) => {
  try {
    await ensureYtDlp(() => {});
    const videoId = extractYoutubeVideoId(url);
    const cacheKey = videoId || `${artist}-${title}`.toLowerCase();
    let entries = recommendationCache.get(cacheKey);

    if (!entries) {
      // 1) Mix automático de YouTube basado en la canción (lo más parecido a "recomendado")
      if (videoId) {
        try {
          const out = await runYtDlpJson([
            '--flat-playlist',
            '--dump-single-json',
            '--playlist-end',
            '25',
            `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`
          ]);
          const data = JSON.parse(out.trim().split('\n').pop());
          entries = data.entries || [];
        } catch {}
      }
      // 2) Respaldo: búsqueda de canciones similares por artista
      if (!entries || entries.length < 3) {
        const q = `${artist && artist !== 'YouTube' ? artist : ''} ${title} mix canciones similares`.trim();
        const out = await runYtDlpJson(['--flat-playlist', '--dump-single-json', `ytsearch20:${q}`]);
        const data = JSON.parse(out.trim().split('\n').pop());
        entries = data.entries || [];
      }
      recommendationCache.set(cacheKey, entries);
      if (recommendationCache.size > 30) {
        recommendationCache.delete(recommendationCache.keys().next().value);
      }
    }

    const skip = new Set(
      [title, ...excludeTitles].map((t) => normalizeTitleForCompare(t)).filter(Boolean)
    );
    const seen = new Set();
    const items = [];
    for (const e of entries) {
      if (!e || !e.id || e.id === videoId) continue;
      const norm = normalizeTitleForCompare(e.title);
      if (!norm || skip.has(norm) || seen.has(norm)) continue;
      if (e.duration && (e.duration > 900 || e.duration < 45)) continue;
      seen.add(norm);
      items.push({
        id: `rec-${e.id}`,
        title: e.title,
        artist: e.uploader || e.channel || 'YouTube',
        duration: e.duration || 0,
        sourceUrl: `https://www.youtube.com/watch?v=${e.id}`,
        thumbnailUrl: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
        searchQuery: `${e.uploader || ''} - ${e.title}`.trim(),
        isRecommended: true
      });
      if (items.length >= 15) break;
    }
    return { ok: true, items };
  } catch (err) {
    return { ok: false, items: [], error: err.message };
  }
});
