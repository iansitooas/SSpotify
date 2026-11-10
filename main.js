const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const zlib = require('zlib');
const { spawn, exec } = require('child_process');

// Optimizaciones de bajo consumo de RAM y GPU para Chromium/Electron
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=192');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('renderer-process-limit', '2');

let mainWindow;

const APP_ROOT = __dirname;
const DATA_DIR = path.join(APP_ROOT, 'data');
const DOWNLOADS_DIR = path.join(APP_ROOT, 'Descargas_MP3');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const BIN_DIR = path.join(APP_ROOT, 'bin');
const YTDLP_PATH = path.join(BIN_DIR, 'yt-dlp.exe');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const ICON_PATH = path.join(APP_ROOT, 'assets', 'icon.ico');
const DEFAULT_GITHUB_REPO = 'iansitooas/SSpotify';

if (process.platform === 'win32') {
  app.setAppUserModelId('com.sspotify.desktop');
}

function ensureWindowsShortcuts() {
  if (process.platform !== 'win32') return;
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

function ensureDirectories() {
  [DATA_DIR, DOWNLOADS_DIR, COVERS_DIR, BIN_DIR].forEach((dir) => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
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
        downloadFolder: DOWNLOADS_DIR,
        audioQuality: '0' // 0 = best (320kbps MP3)
      }
    };
    fs.writeFileSync(LIBRARY_FILE, JSON.stringify(initialData, null, 2), 'utf8');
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
      data.settings = { downloadFolder: DOWNLOADS_DIR, audioQuality: '0', githubRepo: '', githubBranch: 'main' };
    }
    if (!data.profile) {
      data.profile = {
        id: 'SSP-' + Math.random().toString(36).substring(2, 6).toUpperCase(),
        username: process.env.USERNAME || 'Usuario',
        avatarPath: ''
      };
    }
    // Filter out tracks whose files were manually deleted
    data.tracks = data.tracks.filter((t) => t.filePath && fs.existsSync(t.filePath));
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

async function ensureYtDlp(sendProgress) {
  if (fs.existsSync(YTDLP_PATH)) {
    return YTDLP_PATH;
  }
  if (sendProgress) {
    sendProgress({ status: 'Descargando motor yt-dlp.exe por primera vez...', percent: 5 });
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
        const items = trackList.map((t) => {
          const title = t.title || 'Canción';
          const artist = (t.subtitle || '').replace(/\u00a0/g, ' ').trim();
          const durationSec = t.duration ? Math.round(t.duration / 1000) : 0;
          return {
            title,
            artist,
            duration: durationSec,
            thumbnail: defaultCover,
            searchQuery: `${artist} - ${title} audio`
          };
        });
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

  await ensureYtDlp();
  const isUrl = /^https?:\/\//i.test(trimmed);

  let result;
  if (isUrl && trimmed.includes('spotify.com')) {
    result = await resolveSpotifyItems(trimmed);
  } else if (isUrl) {
    // Check if YouTube URL (video or playlist)
    const out = await runYtDlpJson(['--flat-playlist', '--dump-single-json', trimmed]);
    const data = JSON.parse(out.trim().split('\n').pop());

    if (data._type === 'playlist' && Array.isArray(data.entries)) {
      const items = data.entries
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
            title: e.title || ' Pista de YouTube',
            artist: e.uploader || e.channel || data.title || 'YouTube',
            duration: e.duration || 0,
            thumbnail: thumb,
            url: videoUrl
          };
        });
      result = {
        sourceType: 'youtube-playlist',
        collectionTitle: data.title || 'Playlist de YouTube',
        items
      };
    } else {
      // Single video
      const thumb =
        data.thumbnail ||
        (data.id ? `https://i.ytimg.com/vi/${data.id}/hqdefault.jpg` : '');
      result = {
        sourceType: 'youtube-video',
        collectionTitle: data.title || 'Video de YouTube',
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
    // Search query on YouTube (top 12 results)
    const out = await runYtDlpJson(['--flat-playlist', '--dump-single-json', `ytsearch12:${trimmed}`]);
    const data = JSON.parse(out.trim().split('\n').pop());
    const entries = data.entries || [];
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

async function downloadSingleTrack(item, index, total, playlistTargetName, sendEvent) {
  await ensureYtDlp(sendEvent);
  const lib = loadLibrary();
  const outFolder = lib.settings?.downloadFolder || DOWNLOADS_DIR;
  if (!fs.existsSync(outFolder)) {
    fs.mkdirSync(outFolder, { recursive: true });
  }

  const trackId = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cleanTitle = sanitizeFilename(
    item.artist && !item.title.toLowerCase().includes(item.artist.toLowerCase())
      ? `${item.artist} - ${item.title}`
      : item.title
  );

  const finalMp3Path = path.join(outFolder, `${cleanTitle}.mp3`);
  const tempOutputTemplate = path.join(outFolder, `${cleanTitle}.%(ext)s`);

  const targetSource = item.url ? item.url : `ytsearch1:${item.searchQuery || `${item.artist} - ${item.title}`}`;

  sendEvent({
    type: 'item-start',
    index,
    total,
    title: item.title,
    artist: item.artist,
    percent: 0
  });

  // Start cover download in parallel with MP3 extraction
  const coverPromise = downloadCoverImage(item.thumbnail, trackId);

  await new Promise((resolve, reject) => {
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
      '--newline',
      '-o',
      tempOutputTemplate,
      targetSource
    ];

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
          percent: Math.min(95, Math.round(pct))
        });
      } else if (text.includes('[ExtractAudio]')) {
        sendEvent({
          type: 'item-progress',
          index,
          total,
          title: item.title,
          artist: item.artist,
          percent: 98,
          stage: 'Convirtiendo a MP3 (320kbps)...'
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

  // Await parallel cover download
  const localCover = await coverPromise;

  // Get exact duration with ffprobe if needed or use item.duration
  const currentLib = loadLibrary();
  // Avoid duplicate filePath entries
  const existingIdx = currentLib.tracks.findIndex((t) => t.filePath === finalMp3Path);
  const trackRecord = {
    id: existingIdx >= 0 ? currentLib.tracks[existingIdx].id : trackId,
    title: item.title || cleanTitle,
    artist: item.artist || 'Artista Desconocido',
    duration: item.duration || 0,
    filePath: finalMp3Path,
    coverPath: localCover || item.thumbnail || '',
    addedAt: Date.now(),
    sourcePlaylist: playlistTargetName || ''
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

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  ensureWindowsShortcuts();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ==================== IPC HANDLERS ====================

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
  const { items, playlistName } = payload;
  cancelQueueRequested = false;

  const sendEvent = (data) => {
    if (! mainWindow.isDestroyed()) {
      mainWindow.webContents.send('download:progress', data);
    }
  };

  const results = [];
  const errors = [];

  for (let i = 0; i < items.length; i++) {
    if (cancelQueueRequested) break;
    try {
      const trk = await downloadSingleTrack(items[i], i + 1, items.length, playlistName, sendEvent);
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

async function downloadRepoFiles(repo, branch) {
  const filesToUpdate = ['package.json', 'main.js', 'preload.js', 'index.html', 'renderer.js', 'styles.css'];
  for (const file of filesToUpdate) {
    const url = `https://raw.githubusercontent.com/${repo}/${branch}/${file}?t=${Date.now()}`;
    const buf = await fetchUrlBuffer(url, { 'Cache-Control': 'no-cache' });
    fs.writeFileSync(path.join(APP_ROOT, file), buf);
  }
}

ipcMain.handle('updater:getInfo', async () => {
  const lib = loadLibrary();
  return {
    version: getLocalVersion(),
    githubRepo: normalizeGithubRepo(lib.settings?.githubRepo),
    githubBranch: lib.settings?.githubBranch || 'main'
  };
});

ipcMain.handle('updater:check', async () => {
  const lib = loadLibrary();
  const repo = normalizeGithubRepo(lib.settings?.githubRepo);
  const branch = lib.settings?.githubBranch || 'main';
  const localVersion = getLocalVersion();

  try {
    const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/package.json?t=${Date.now()}`;
    const buf = await fetchUrlBuffer(rawUrl, { 'Cache-Control': 'no-cache' });
    const remotePkg = JSON.parse(buf.toString('utf8'));
    const remoteVersion = remotePkg.version || '1.0.0';
    const hasUpdate = remoteVersion !== localVersion;
    if (hasUpdate) {
      // Descargar automáticamente la actualización en segundo plano
      await downloadRepoFiles(repo, branch);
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
    return {
      ok: false,
      error: `Sin cambios pendientes (${err.message})`
    };
  }
});

ipcMain.handle('updater:apply', async () => {
  const lib = loadLibrary();
  const repo = normalizeGithubRepo(lib.settings?.githubRepo);
  const branch = lib.settings?.githubBranch || 'main';
  try {
    await downloadRepoFiles(repo, branch);
    return { ok: true, newVersion: getLocalVersion() };
  } catch (err) {
    return { ok: false, error: `Error al descargar actualización: ${err.message}` };
  }
});

ipcMain.handle('playlist:delete', async (_event, playlistId) => {
  const lib = loadLibrary();
  lib.playlists = lib.playlists.filter((p) => p.id !== playlistId);
  saveLibrary(lib);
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
  const folder = lib.settings?.downloadFolder || DOWNLOADS_DIR;
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
  shell.openPath(folder);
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
        coverPath: '',
        addedAt: Date.now(),
        sourcePlaylist: 'Importados'
      });
    }
  }
  saveLibrary(lib);
  return lib;
});
