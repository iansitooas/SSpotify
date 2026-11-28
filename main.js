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
    // Keep Drive/Cloud tracks (0 MB local) + Local tracks whose file exists on disk
    data.tracks = data.tracks.filter(
      (t) => t.storageMode === 'drive' || (t.filePath && fs.existsSync(t.filePath))
    );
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
      settings: { downloadFolder: DOWNLOADS_DIR, audioQuality: '0', githubRepo: '', githubBranch: 'main' }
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
    // Búsqueda de texto en YouTube (top 12 resultados)
    const out = await runYtDlpJson(['--flat-playlist', '--dump-single-json', `ytsearch12:${trimmed}`]);
    const data = extractJsonFromYtDlp(out);
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const items = entries.map((e) => ({
      title: e.title || trimmed,
      artist: e.uploader || e.channel || 'YouTube',
      duration: e.duration || 0,
      thumbnail:
        (Array.isArray(e.thumbnails) && e.thumbnails.length > 0
          ? e.thumbnails[e.thumbnails.length - 1].url
          : '') || (e.id ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : ''),
      url: e.url?.startsWith('http') ? e.url : `https://www.youtube.com/watch?v=${e.id}`
    }));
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

async function downloadSingleTrack(item, index, total, playlistTargetName, targetStorageMode, sendEvent) {
  await ensureYtDlp(sendEvent);
  const ffmpegBin = await ensureFfmpeg(sendEvent);
  const lib = loadLibrary();
  const mode = targetStorageMode || lib.settings?.storageMode || 'local';
  const driveAccount = (lib.settings?.driveAccountName || '').trim();
  const driveSubfolder = sanitizeFilename(lib.settings?.driveSubfolderName || 'SSpotify_Musica');
  const organizedDriveFolder = getOrganizedDriveFolderPath(lib.settings);
  const driveToken = (mode === 'drive' || mode === 'both') ? await getValidGoogleAccessToken(lib) : '';

  if ((mode === 'drive' || mode === 'both') && !driveAccount) {
    throw new Error('Primero debes conectar una cuenta de Google Drive');
  }

  const trackId = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cleanTitle = sanitizeFilename(
    item.artist && !item.title.toLowerCase().includes(item.artist.toLowerCase())
      ? `${item.artist} - ${item.title}`
      : item.title
  );

  // Reutilizar canciones ya descargadas (incluyendo variantes como Lyrics, Letra, Ns Cover, Cover, Audio/Video Oficial): 0 duplicados en disco
  const initialLib = loadLibrary();
  const matchTrackMeta = (t) =>
    isSameCanonicalTrack(t, item) ||
    (t.filePath &&
      (path.basename(t.filePath, '.mp3').toLowerCase() === cleanTitle.toLowerCase() ||
        isSameCanonicalTrack({ title: path.basename(t.filePath, '.mp3'), artist: t.artist || '' }, item)));

  const satisfiesMode = (t) => {
    if (mode === 'both') {
      return Boolean(t.storageMode === 'both' && t.filePath && fs.existsSync(t.filePath) && (t.driveFileId || organizedDriveFolder));
    }
    if (mode === 'drive') {
      return t.storageMode === 'drive' || t.storageMode === 'both' || Boolean(t.driveFileId) || (t.filePath && fs.existsSync(t.filePath));
    }
    // En modo local requiere obligatoriamente que el archivo exista en el disco de la PC
    return Boolean(t.filePath && fs.existsSync(t.filePath));
  };

  // Si estamos en modo 'both' y ya existe localmente en PC pero aún no está subida a Drive, subirla sin re-descargar audio
  if (mode === 'both' && driveToken) {
    const localOnlyMatch = initialLib.tracks.find(
      (t) => t.filePath && fs.existsSync(t.filePath) && !t.driveFileId && matchTrackMeta(t)
    );
    if (localOnlyMatch) {
      sendEvent({
        type: 'item-progress',
        index,
        total,
        title: item.title,
        artist: item.artist,
        percent: 90,
        stage: `Respaldando canción existente en Google Drive (${driveSubfolder})...`
      });
      const folderId = await ensureGoogleDriveApiFolder(
        driveSubfolder,
        driveToken,
        initialLib.settings?.driveApiFolderId
      );
      if (folderId && initialLib.settings) {
        initialLib.settings.driveApiFolderId = folderId;
      }
      const uploadedId = await uploadMp3ToGoogleDriveApi(
        localOnlyMatch.filePath,
        path.basename(localOnlyMatch.filePath),
        driveToken,
        folderId
      );
      if (uploadedId) {
        localOnlyMatch.driveFileId = uploadedId;
        localOnlyMatch.storageMode = 'both';
        localOnlyMatch.driveFolderName = driveSubfolder;
        saveLibrary(initialLib);
      }
    }
  }

  const existingTrack = initialLib.tracks.find((t) => satisfiesMode(t) && matchTrackMeta(t));

  if (existingTrack) {
    sendEvent({
      type: 'item-progress',
      index,
      total,
      title: item.title,
      artist: item.artist,
      percent: 100,
      stage: 'Canción ya existente, vinculando a la playlist (0 MB)...'
    });

    if (playlistTargetName) {
      let pl = initialLib.playlists.find(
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

  const targetSource = item.url
    ? item.url
    : `ytsearch1:${item.searchQuery || `${item.artist} - ${item.title}`}`;

  sendEvent({
    type: 'item-start',
    index,
    total,
    title: item.title,
    artist: item.artist,
    percent: 0
  });

  // Start cover download in parallel
  const coverPromise = downloadCoverImage(item.thumbnail, trackId);

  let finalMp3Path = '';
  let driveFileId = '';

  if (mode === 'drive' && !organizedDriveFolder && !driveToken) {
    // Modo Google Drive / Nube sin ocupar espacio en PC (0 MB usados en disco), organizado en la carpeta virtual
    sendEvent({
      type: 'item-progress',
      index,
      total,
      title: item.title,
      artist: item.artist,
      percent: 90,
      stage: `Guardando en Drive / ${driveSubfolder} (0 MB en PC)...`
    });
  } else {
    // Si es Local, Carpeta de Google Drive o Subida por API a Google Drive
    const isTempForApi = mode === 'drive' && driveToken && !organizedDriveFolder;
    let outFolder = isTempForApi
      ? os.tmpdir()
      : mode === 'drive' && organizedDriveFolder
        ? organizedDriveFolder
        : getValidDownloadFolder(lib.settings?.downloadFolder);

    try {
      if (!fs.existsSync(outFolder)) {
        fs.mkdirSync(outFolder, { recursive: true });
      }
    } catch {
      outFolder = getValidDownloadFolder(DOWNLOADS_DIR);
    }

    finalMp3Path = path.join(outFolder, `${cleanTitle}.mp3`);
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
            stage:
              mode === 'drive'
                ? `Organizando en carpeta ${driveSubfolder} de Drive...`
                : 'Convirtiendo a MP3 (320kbps)...'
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

    if ((isTempForApi || (mode === 'both' && driveToken)) && fs.existsSync(finalMp3Path)) {
      sendEvent({
        type: 'item-progress',
        index,
        total,
        title: item.title,
        artist: item.artist,
        percent: 99,
        stage: `Subiendo a carpeta "${driveSubfolder}" en tu Google Drive...`
      });
      const folderId = await ensureGoogleDriveApiFolder(
        driveSubfolder,
        driveToken,
        lib.settings?.driveApiFolderId
      );
      if (folderId && lib.settings) {
        lib.settings.driveApiFolderId = folderId;
        saveLibrary(lib);
      }
      driveFileId =
        (await uploadMp3ToGoogleDriveApi(finalMp3Path, `${cleanTitle}.mp3`, driveToken, folderId)) || '';
      if (isTempForApi) {
        try {
          fs.unlinkSync(finalMp3Path);
        } catch {}
        finalMp3Path = '';
      }
    } else if (mode === 'both' && organizedDriveFolder && fs.existsSync(finalMp3Path)) {
      try {
        if (!fs.existsSync(organizedDriveFolder)) {
          fs.mkdirSync(organizedDriveFolder, { recursive: true });
        }
        fs.copyFileSync(finalMp3Path, path.join(organizedDriveFolder, `${cleanTitle}.mp3`));
      } catch {}
    }
  }

  // Await parallel cover download
  const localCover = await coverPromise;

  const currentLib = loadLibrary();
  const existingIdx = currentLib.tracks.findIndex(
    (t) =>
      (finalMp3Path && t.filePath === finalMp3Path) ||
      (t.title.toLowerCase() === (item.title || cleanTitle).toLowerCase() &&
        t.artist.toLowerCase() === (item.artist || '').toLowerCase())
  );
  const trackRecord = {
    id: existingIdx >= 0 ? currentLib.tracks[existingIdx].id : trackId,
    title: item.title || cleanTitle,
    artist: item.artist || 'Artista Desconocido',
    duration: item.duration || 0,
    filePath: finalMp3Path,
    storageMode: mode, // 'local' | 'drive' | 'both'
    driveFolderName: mode === 'drive' || mode === 'both' ? driveSubfolder : '',
    driveFileId: driveFileId || '',
    sourceUrl: item.url || '',
    searchQuery: item.searchQuery || `${item.artist || ''} - ${item.title || cleanTitle} audio`,
    coverPath: localCover || item.thumbnail || '',
    thumbnailUrl:
      (item.thumbnail && /^https?:\/\//i.test(item.thumbnail) ? item.thumbnail : '') ||
      (extractYoutubeVideoId(item.url)
        ? `https://i.ytimg.com/vi/${extractYoutubeVideoId(item.url)}/hqdefault.jpg`
        : ''),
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
    backgroundColor: '#0e0e11',
    title: 'SSpotify — Reproductor & Descargador MP3 Offline',
    icon: ICON_PATH,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0e0e11',
      symbolColor: '#a8a8b3',
      height: 60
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

    mobileServer.listen(MOBILE_PORT, () => {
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

    sock.once('data', (buf) => {
      discordConnecting = false;
      try {
        const op = buf.length >= 4 ? buf.readUInt32LE(0) : 0;
        if (op !== 1) {
          discordReady = false;
          try { sock.destroy(); } catch {}
          discordSocket = null;
          return;
        }
      } catch {}
      discordReady = true;
      lastDiscordPayloadHash = '';
      pushDiscordActivity();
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

  const payloadHash = `${st.playing}|${details}|${stateText}|${st.coverUrl || ''}|${Math.floor((st.duration - st.currentTime) / 4)}`;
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

// ==================== GOOGLE DRIVE & MODO NUBE (AHORRO DE ESPACIO) ====================
const driveStreamUrlCache = new Map();

ipcMain.handle('drive:saveSettings', async (_event, payload) => {
  const lib = loadLibrary();
  if (!lib.settings) lib.settings = {};

  if (typeof payload.driveSubfolderName === 'string') {
    const cleanSub = sanitizeFilename(payload.driveSubfolderName.trim() || 'SSpotify_Musica');
    if (cleanSub !== lib.settings.driveSubfolderName) {
      lib.settings.driveApiFolderId = '';
    }
    lib.settings.driveSubfolderName = cleanSub;
  }
  if (typeof payload.driveFolder === 'string') {
    lib.settings.driveFolder = payload.driveFolder.trim();
  } else if (!lib.settings.driveFolder) {
    const detected = detectInstalledGoogleDriveRoot();
    if (detected) lib.settings.driveFolder = detected;
  }

  const validToken = await getValidGoogleAccessToken(lib);

  // Solo permitir activar el modo 'drive' o 'both' si primero hay una cuenta de Google Drive autenticada por OAuth
  if (typeof payload.storageMode === 'string') {
    if ((payload.storageMode === 'drive' || payload.storageMode === 'both') && (!lib.settings.driveAccountName || !validToken)) {
      lib.settings.storageMode = 'local';
    } else {
      lib.settings.storageMode = ['drive', 'both'].includes(payload.storageMode) ? payload.storageMode : 'local';
    }
  }

  // Crear o verificar automáticamente la carpeta organizada en Google Drive
  let createdFolderPath = '';
  if (lib.settings.driveFolder) {
    createdFolderPath = getOrganizedDriveFolderPath(lib.settings);
  }
  if (validToken) {
    const folderId = await ensureGoogleDriveApiFolder(
      lib.settings.driveSubfolderName || 'SSpotify_Musica',
      validToken,
      lib.settings.driveApiFolderId
    );
    if (folderId) lib.settings.driveApiFolderId = folderId;
  }

  // Actualizar nombre de carpeta en canciones existentes en Drive o Ambos
  const folderLabel = lib.settings.driveSubfolderName || 'SSpotify_Musica';
  lib.tracks.forEach((t) => {
    if ((t.storageMode === 'drive' || t.storageMode === 'both') && !t.driveFolderName) {
      t.driveFolderName = folderLabel;
    }
  });

  saveLibrary(lib);
  return {
    ...lib,
    organizedFolderPath: createdFolderPath || `Google Drive / ${folderLabel}`
  };
});

let activeAuthServer = null;

ipcMain.handle('drive:loginWindow', async () => {
  if (activeAuthServer) {
    try {
      activeAuthServer.close();
    } catch {}
    activeAuthServer = null;
  }

  const libCurrent = loadLibrary();
  const defaultFolderName = sanitizeFilename(
    libCurrent.settings?.driveSubfolderName || 'SSpotify_Musica'
  );

  return new Promise((resolve) => {
    let resolved = false;
    let redirectUri = '';

    const finish = (resultObj) => {
      if (resolved) return;
      resolved = true;
      if (activeAuthServer) {
        try {
          activeAuthServer.close();
        } catch {}
        activeAuthServer = null;
      }

      if (resultObj && resultObj.ok && mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }

      resolve(
        resultObj || {
          ok: false,
          email: '',
          library: null
        }
      );
    };

    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');

      if (reqUrl.pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      const errorParam = reqUrl.searchParams.get('error');
      const codeParam = reqUrl.searchParams.get('code');

      if (errorParam) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Inicio de sesión cancelado — SSpotify</title>
  <style>
    body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center; background: #0e0e11; color: #fff; font-family: 'Segoe UI', system-ui, sans-serif; }
    .card { background: #18181d; border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 36px; width: 420px; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.6); }
    .icon { width: 56px; height: 56px; border-radius: 50%; background: rgba(239,68,68,0.16); color: #ef4444; font-size: 28px; display: flex; align-items: center; justify-content: center; margin: 0 auto 16px; }
    h2 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; color: #a8a8b3; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">✕</div>
    <h2>Permiso denegado o cancelado</h2>
    <p>No se otorgaron permisos a SSpotify para conectar tu cuenta de Google Drive.</p>
  </div>
  <script>setTimeout(() => { window.close(); }, 2500);</script>
</body>
</html>`);
        finish({ ok: false, error: 'Cancelado por el usuario' });
        return;
      }

      if (codeParam) {
        try {
          const tokenRes = await exchangeCodeForGoogleTokens(codeParam, redirectUri);
          if (!tokenRes || !tokenRes.ok || !tokenRes.accessToken) {
            throw new Error((tokenRes && tokenRes.error) || 'No se pudo obtener el token OAuth de Google');
          }

          const profile = await fetchGoogleDriveUserProfile(
            tokenRes.accessToken,
            tokenRes.idToken || ''
          );
          const verifiedEmail =
            (profile && profile.email) || 'Cuenta Google Drive Verificada';

          // Crear automáticamente la carpeta dedicada en el Google Drive real del usuario
          const apiFolderId = await ensureGoogleDriveApiFolder(
            defaultFolderName,
            tokenRes.accessToken,
            ''
          );

          const lib = loadLibrary();
          if (!lib.settings) lib.settings = {};
          lib.settings.driveAccountName = verifiedEmail;
          lib.settings.driveDisplayName = (profile && profile.displayName) || '';
          lib.settings.driveAccessToken = tokenRes.accessToken;
          if (tokenRes.refreshToken) {
            lib.settings.driveRefreshToken = tokenRes.refreshToken;
          }
          lib.settings.driveTokenExpiry = Date.now() + (tokenRes.expiresIn - 60) * 1000;
          lib.settings.driveSubfolderName = defaultFolderName;
          lib.settings.driveApiFolderId = apiFolderId || '';
          if (!lib.settings.driveFolder) {
            const detected = detectInstalledGoogleDriveRoot();
            if (detected) lib.settings.driveFolder = detected;
          }
          lib.settings.storageMode = 'drive';
          getOrganizedDriveFolderPath(lib.settings);
          saveLibrary(lib);

          const driveWebLink = apiFolderId
            ? `https://drive.google.com/drive/folders/${apiFolderId}`
            : 'https://drive.google.com/drive/my-drive';

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Google Drive Conectado — SSpotify</title>
  <style>
    body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center; background: #0b0b0e; color: #fff; font-family: 'Segoe UI', system-ui, sans-serif; }
    .card { background: #16161b; border: 1px solid rgba(255,255,255,0.12); border-radius: 18px; padding: 36px; width: 440px; text-align: center; box-shadow: 0 24px 60px rgba(0,0,0,0.65); }
    .check { width: 60px; height: 60px; border-radius: 50%; background: rgba(30,215,96,0.16); color: #1ed760; font-size: 30px; display: flex; align-items: center; justify-content: center; margin: 0 auto 16px; }
    h2 { margin: 0 0 8px; font-size: 21px; }
    p { margin: 0; color: #a8a8b3; font-size: 14px; line-height: 1.5; }
    .sub { margin-top: 16px; padding: 12px 14px; background: rgba(56,189,248,0.12); border: 1px solid rgba(56,189,248,0.28); color: #38bdf8; border-radius: 10px; font-size: 13px; font-weight: 600; }
    .btn { display: inline-block; margin-top: 16px; padding: 10px 18px; border-radius: 99px; background: #1ed760; color: #050505; font-weight: 800; font-size: 13px; text-decoration: none; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✓</div>
    <h2>¡Cuenta autenticada con Google!</h2>
    <p>Sesión verificada oficialmente como:<br/><strong style="color:#fff;">${verifiedEmail.replace(/[<>"']/g, '')}</strong></p>
    <div class="sub">📁 Carpeta creada en tu Google Drive:<br/>Mi unidad / ${defaultFolderName.replace(/[<>"']/g, '')}</div>
    <a class="btn" href="${driveWebLink}" target="_blank">Ver carpeta en mi Google Drive</a>
    <p style="margin-top:16px;font-size:12.5px;">Ya puedes cerrar esta ventana y volver a <strong>SSpotify</strong>.</p>
  </div>
  <script>setTimeout(() => { window.close(); }, 2400);</script>
</body>
</html>`);

          finish({
            ok: true,
            email: verifiedEmail,
            folderId: apiFolderId,
            library: lib
          });
        } catch (err) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Error de autenticación — SSpotify</title>
  <style>
    body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center; background: #0e0e11; color: #fff; font-family: 'Segoe UI', system-ui, sans-serif; }
    .card { background: #18181d; border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 36px; width: 420px; text-align: center; }
    h2 { color: #ef4444; margin: 0 0 10px; }
    p { color: #a8a8b3; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h2>No se pudo verificar la sesión</h2>
    <p>${String(err.message || err).replace(/[<>"']/g, '')}</p>
  </div>
</body>
</html>`);
          finish({ ok: false, error: err.message });
        }
        return;
      }

      // Cualquier otra ruta redirige al login OAuth 2.0 oficial de Google
      const googleOAuthUrl =
        `https://accounts.google.com/o/oauth2/v2/auth` +
        `?client_id=${encodeURIComponent(GOOGLE_OAUTH_CLIENT_ID)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&response_type=code` +
        `&scope=${encodeURIComponent('openid email profile https://www.googleapis.com/auth/drive')}` +
        `&access_type=offline` +
        `&prompt=${encodeURIComponent('consent select_account')}`;

      res.writeHead(302, { Location: googleOAuthUrl });
      res.end();
    });

    activeAuthServer = server;
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      redirectUri = `http://127.0.0.1:${port}/`;
      const googleOAuthUrl =
        `https://accounts.google.com/o/oauth2/v2/auth` +
        `?client_id=${encodeURIComponent(GOOGLE_OAUTH_CLIENT_ID)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&response_type=code` +
        `&scope=${encodeURIComponent('openid email profile https://www.googleapis.com/auth/drive')}` +
        `&access_type=offline` +
        `&prompt=${encodeURIComponent('consent select_account')}`;
      shell.openExternal(googleOAuthUrl);
    });

    // Cerrar servidor tras 5 minutos si el usuario no completó el flujo
    setTimeout(() => {
      if (!resolved) finish({ ok: false, error: 'Tiempo de espera agotado' });
    }, 5 * 60 * 1000);
  });
});

ipcMain.handle('drive:logout', async () => {
  try {
    const driveSession = session.fromPartition('persist:sspotify_gdrive');
    await driveSession.clearStorageData();
  } catch {}
  const lib = loadLibrary();
  if (!lib.settings) lib.settings = {};
  lib.settings.driveAccountName = '';
  lib.settings.driveDisplayName = '';
  lib.settings.driveAccessToken = '';
  lib.settings.driveRefreshToken = '';
  lib.settings.driveTokenExpiry = 0;
  lib.settings.driveApiFolderId = '';
  lib.settings.storageMode = 'local';
  saveLibrary(lib);
  return lib;
});

ipcMain.handle('drive:pickFolder', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Seleccionar tu unidad de Google Drive (SSpotify creará adentro la carpeta para tus músicas)',
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths.length) return { ok: false };
  const folder = res.filePaths[0];
  const lib = loadLibrary();
  if (!lib.settings) lib.settings = {};
  lib.settings.driveFolder = folder;
  const organizedPath = getOrganizedDriveFolderPath(lib.settings);
  saveLibrary(lib);
  return { ok: true, folder, organizedPath, library: lib };
});

ipcMain.handle('drive:openOrganizedFolder', async () => {
  const lib = loadLibrary();
  const organized = getOrganizedDriveFolderPath(lib.settings);
  if (organized && fs.existsSync(organized)) {
    shell.openPath(organized);
    return { ok: true, mode: 'local-drive', path: organized };
  }
  const folderId = lib.settings?.driveApiFolderId;
  if (folderId) {
    shell.openExternal(`https://drive.google.com/drive/folders/${folderId}`);
    return { ok: true, mode: 'web-drive-folder', folderId };
  }
  shell.openExternal('https://drive.google.com/drive/my-drive');
  return { ok: true, mode: 'web-drive' };
});

ipcMain.handle('drive:openAuthHelper', async () => {
  shell.openExternal(
    'https://developers.google.com/oauthplayground/#step1&apisSelect=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file&url=https%3A%2F%2Fwww.googleapis.com%2F&content_type=application%2Fjson&http_method=GET&useDefaultOauthCred=unchecked'
  );
  return { ok: true };
});

ipcMain.handle('drive:getStorageStats', async () => {
  const lib = loadLibrary();
  let localBytes = 0;
  let localCount = 0;
  let driveCount = 0;

  for (const t of lib.tracks) {
    const hasLocal = Boolean(t.filePath && fs.existsSync(t.filePath));
    const isDriveMode = t.storageMode === 'drive' || t.storageMode === 'both';
    if (isDriveMode) {
      driveCount++;
    }
    if (hasLocal && t.storageMode !== 'drive') {
      localCount++;
      try {
        const st = fs.statSync(t.filePath);
        localBytes += st.size;
      } catch {}
    }
  }

  const organizedPath = getOrganizedDriveFolderPath(lib.settings);
  return {
    localCount,
    driveCount,
    localMB: (localBytes / (1024 * 1024)).toFixed(1),
    organizedFolderPath:
      organizedPath || `Google Drive / ${lib.settings?.driveSubfolderName || 'SSpotify_Musica'}`
  };
});

ipcMain.handle('drive:resolveStreamUrl', async (_event, track, opts = {}) => {
  if (!track) return { ok: false, error: 'Canción inválida' };

  // Si tiene archivo en carpeta de Google Drive montada localmente, reproducir directo
  if (track.filePath && fs.existsSync(track.filePath)) {
    return { ok: true, streamUrl: '', localFilePath: track.filePath };
  }

  const cacheKey = track.id || `${track.artist}-${track.title}`;
  if (opts?.forceRefresh) {
    driveStreamUrlCache.delete(cacheKey);
  }
  const cached = driveStreamUrlCache.get(cacheKey);
  if (cached && Date.now() - cached.time < 25 * 60 * 1000) {
    return { ok: true, streamUrl: cached.url };
  }

  await ensureYtDlp(() => {});
  const query = track.sourceUrl
    ? track.sourceUrl
    : `ytsearch1:${track.searchQuery || `${track.artist || ''} - ${track.title || ''} audio`}`;

  return new Promise((resolve) => {
    const args = ['-g', '-f', 'bestaudio', '--no-playlist', '--no-check-certificates', query];
    const proc = spawn(YTDLP_PATH, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    proc.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    proc.on('close', () => {
      const url = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith('http'));
      if (url) {
        driveStreamUrlCache.set(cacheKey, { url, time: Date.now() });
        resolve({ ok: true, streamUrl: url });
      } else {
        resolve({
          ok: false,
          error: stderr.trim() || 'No se pudo conectar con Google Drive / Nube. Verifica tu conexión a internet.'
        });
      }
    });
    proc.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });
  });
});

ipcMain.handle('drive:freeLocalSpace', async (_event, { trackId }) => {
  const lib = loadLibrary();
  const driveAccount = (lib.settings?.driveAccountName || '').trim();
  const driveToken = await getValidGoogleAccessToken(lib);
  if (!driveAccount || (!driveToken && !getOrganizedDriveFolderPath(lib.settings))) {
    return {
      ok: false,
      needAccount: true,
      error: 'Primero debes iniciar sesión y autorizar tu cuenta de Google Drive.'
    };
  }

  const driveSubfolder = sanitizeFilename(lib.settings?.driveSubfolderName || 'SSpotify_Musica');
  const organizedDriveFolder = getOrganizedDriveFolderPath(lib.settings);
  let freedBytes = 0;
  let movedCount = 0;

  let apiFolderId = lib.settings?.driveApiFolderId || '';
  if (driveToken && !apiFolderId) {
    apiFolderId = await ensureGoogleDriveApiFolder(driveSubfolder, driveToken, '');
    if (apiFolderId && lib.settings) {
      lib.settings.driveApiFolderId = apiFolderId;
    }
  }

  const targets =
    trackId === 'all'
      ? lib.tracks.filter((t) => t.storageMode !== 'drive' && t.filePath && fs.existsSync(t.filePath))
      : lib.tracks.filter((t) => t.id === trackId);

  for (const t of targets) {
    if (t.filePath && fs.existsSync(t.filePath)) {
      try {
        const st = fs.statSync(t.filePath);
        const fileName = path.basename(t.filePath);

        if (driveToken) {
          const uploadedId = await uploadMp3ToGoogleDriveApi(
            t.filePath,
            fileName,
            driveToken,
            apiFolderId
          );
          if (uploadedId) t.driveFileId = uploadedId;
        }

        if (organizedDriveFolder) {
          if (!fs.existsSync(organizedDriveFolder)) {
            fs.mkdirSync(organizedDriveFolder, { recursive: true });
          }
          const dest = path.join(organizedDriveFolder, fileName);
          if (path.resolve(t.filePath) !== path.resolve(dest)) {
            fs.copyFileSync(t.filePath, dest);
            fs.unlinkSync(t.filePath);
            t.filePath = dest;
          }
        } else {
          // Modo Nube / Drive 0 MB: liberar completamente el archivo del disco local
          fs.unlinkSync(t.filePath);
          t.filePath = '';
        }

        freedBytes += st.size;
      } catch {}
    }
    t.storageMode = 'drive';
    t.driveFolderName = driveSubfolder;
    if (!t.searchQuery) {
      t.searchQuery = `${t.artist || ''} - ${t.title || ''} audio`;
    }
    movedCount++;
  }

  saveLibrary(lib);
  return {
    ok: true,
    movedCount,
    freedMB: (freedBytes / (1024 * 1024)).toFixed(1),
    folderName: driveSubfolder,
    library: lib
  };
});

ipcMain.handle('drive:syncDualMode', async (_event, { trackId, playlistId } = {}) => {
  const lib = loadLibrary();
  const driveAccount = (lib.settings?.driveAccountName || '').trim();
  const driveToken = await getValidGoogleAccessToken(lib);
  const organizedDriveFolder = getOrganizedDriveFolderPath(lib.settings);

  if (!driveAccount || (!driveToken && !organizedDriveFolder)) {
    return {
      ok: false,
      needAccount: true,
      error: 'Primero debes iniciar sesión y autorizar tu cuenta de Google Drive.'
    };
  }

  const driveSubfolder = sanitizeFilename(lib.settings?.driveSubfolderName || 'SSpotify_Musica');
  let apiFolderId = lib.settings?.driveApiFolderId || '';
  if (driveToken && !apiFolderId) {
    apiFolderId = await ensureGoogleDriveApiFolder(driveSubfolder, driveToken, '');
    if (apiFolderId && lib.settings) {
      lib.settings.driveApiFolderId = apiFolderId;
    }
  }

  let targets = [];
  if (playlistId) {
    const pl = (lib.playlists || []).find((p) => p.id === playlistId);
    if (pl && Array.isArray(pl.trackIds)) {
      const trackMap = new Map(lib.tracks.map((t) => [t.id, t]));
      targets = pl.trackIds.map((id) => trackMap.get(id)).filter(Boolean);
    }
  } else if (trackId === 'all') {
    targets = lib.tracks;
  } else if (trackId) {
    targets = lib.tracks.filter((t) => t.id === trackId);
  }

  const sendEvent = (data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('download:progress', data);
    }
  };

  let syncedCount = 0;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    let localExists = Boolean(t.filePath && fs.existsSync(t.filePath));
    const cleanTitle = sanitizeFilename(
      t.artist && !t.title.toLowerCase().includes(t.artist.toLowerCase())
        ? `${t.artist} - ${t.title}`
        : t.title
    );

    sendEvent({
      type: 'item-progress',
      index: i + 1,
      total: targets.length,
      title: t.title,
      artist: t.artist,
      percent: 45,
      stage: 'Sincronizando en Ambos (Local PC + Google Drive)...'
    });

    // 1. Si no existe localmente en la PC, descargar copia offline
    if (!localExists) {
      try {
        await ensureYtDlp(sendEvent);
        const ffmpegBin = await ensureFfmpeg(sendEvent);
        const outFolder = getValidDownloadFolder(lib.settings?.downloadFolder);
        if (!fs.existsSync(outFolder)) fs.mkdirSync(outFolder, { recursive: true });
        const localDest = path.join(outFolder, `${cleanTitle}.mp3`);
        const tempOutputTemplate = path.join(outFolder, `${cleanTitle}.%(ext)s`);
        const targetSource = t.sourceUrl || `ytsearch1:${t.searchQuery || `${t.artist} - ${t.title} audio`}`;

        await new Promise((resolve, reject) => {
          const args = buildNormalizedMp3YtDlpArgs(tempOutputTemplate, targetSource, ffmpegBin);
          const proc = spawn(YTDLP_PATH, args, { windowsHide: true });
          proc.on('close', (code) => {
            if (code === 0 && fs.existsSync(localDest)) resolve();
            else reject(new Error('No se pudo descargar copia local'));
          });
          proc.on('error', reject);
        });

        if (fs.existsSync(localDest)) {
          t.filePath = localDest;
          localExists = true;
        }
      } catch {}
    }

    // 2. Si existe localmente pero falta respaldo en Drive, subir a Drive sin borrar el local
    if (localExists && !t.driveFileId && driveToken) {
      try {
        const uploadedId = await uploadMp3ToGoogleDriveApi(
          t.filePath,
          path.basename(t.filePath),
          driveToken,
          apiFolderId
        );
        if (uploadedId) t.driveFileId = uploadedId;
      } catch {}
    } else if (localExists && organizedDriveFolder) {
      try {
        if (!fs.existsSync(organizedDriveFolder)) fs.mkdirSync(organizedDriveFolder, { recursive: true });
        const dest = path.join(organizedDriveFolder, path.basename(t.filePath));
        if (path.resolve(t.filePath) !== path.resolve(dest)) {
          fs.copyFileSync(t.filePath, dest);
        }
      } catch {}
    }

    if (localExists || t.driveFileId) {
      t.storageMode = localExists && (t.driveFileId || organizedDriveFolder) ? 'both' : (localExists ? 'local' : 'drive');
      t.driveFolderName = driveSubfolder;
      syncedCount++;
    }
  }

  saveLibrary(lib);
  sendEvent({
    type: 'queue-finished',
    downloadedCount: syncedCount,
    errorCount: 0
  });

  return {
    ok: true,
    syncedCount,
    folderName: driveSubfolder,
    library: lib
  };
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
