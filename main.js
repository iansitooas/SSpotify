const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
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
    // Si está en modo drive pero aún no vinculó ninguna cuenta, volver a local hasta que vincule una
    if (data.settings.storageMode === 'drive' && !data.settings.driveAccountName) {
      data.settings.storageMode = 'local';
    }
    if (!data.profile) {
      data.profile = {
        id: 'SSP-' + Math.random().toString(36).substring(2, 6).toUpperCase(),
        username: process.env.USERNAME || 'Usuario',
        avatarPath: ''
      };
    }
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
function ensureGoogleDriveApiFolder(folderName, accessToken, cachedFolderId) {
  return new Promise((resolve) => {
    if (!accessToken) return resolve('');
    if (cachedFolderId) return resolve(cachedFolderId);

    const body = JSON.stringify({
      name: folderName || 'SSpotify_Musica',
      mimeType: 'application/vnd.google-apps.folder'
    });

    const req = https.request(
      'https://www.googleapis.com/drive/v3/files?fields=id,name',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken.trim()}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString('utf8')));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(raw);
              return resolve(parsed.id || '');
            } catch {}
          }
          resolve('');
        });
      }
    );
    req.on('error', () => resolve(''));
    req.write(body);
    req.end();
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
  const lib = loadLibrary();
  const mode = targetStorageMode || lib.settings?.storageMode || 'local';
  const driveAccount = (lib.settings?.driveAccountName || '').trim();
  const driveSubfolder = sanitizeFilename(lib.settings?.driveSubfolderName || 'SSpotify_Musica');
  const organizedDriveFolder = getOrganizedDriveFolderPath(lib.settings);
  const driveToken = lib.settings?.driveAccessToken || '';

  if (mode === 'drive' && !driveAccount) {
    throw new Error('Primero debes conectar una cuenta de Google Drive');
  }

  const trackId = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cleanTitle = sanitizeFilename(
    item.artist && !item.title.toLowerCase().includes(item.artist.toLowerCase())
      ? `${item.artist} - ${item.title}`
      : item.title
  );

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
    const outFolder = isTempForApi
      ? os.tmpdir()
      : mode === 'drive' && organizedDriveFolder
        ? organizedDriveFolder
        : lib.settings?.downloadFolder || DOWNLOADS_DIR;

    if (!fs.existsSync(outFolder)) {
      fs.mkdirSync(outFolder, { recursive: true });
    }

    finalMp3Path = path.join(outFolder, `${cleanTitle}.mp3`);
    const tempOutputTemplate = path.join(outFolder, `${cleanTitle}.%(ext)s`);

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

    if (isTempForApi && fs.existsSync(finalMp3Path)) {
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
      try {
        fs.unlinkSync(finalMp3Path);
      } catch {}
      finalMp3Path = '';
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
    storageMode: mode, // 'local' | 'drive'
    driveFolderName: mode === 'drive' ? driveSubfolder : '',
    driveFileId: driveFileId || '',
    sourceUrl: item.url || '',
    searchQuery: item.searchQuery || `${item.artist || ''} - ${item.title || cleanTitle} audio`,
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
    const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/package.json?t=${Date.now()}`;
    const buf = await fetchUrlBuffer(rawUrl, { 'Cache-Control': 'no-cache' });
    const remotePkg = JSON.parse(buf.toString('utf8'));
    const remoteVersion = remotePkg.version || '1.0.0';
    const hasUpdate = remoteVersion !== localVersion;
    if (hasUpdate) {
      // Descargar automáticamente la actualización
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

ipcMain.handle('updater:restartApp', async () => {
  setTimeout(() => {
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

  if (typeof payload.driveAccountName === 'string') {
    lib.settings.driveAccountName = payload.driveAccountName.trim();
  }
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
  if (typeof payload.driveAccessToken === 'string') {
    lib.settings.driveAccessToken = payload.driveAccessToken.trim();
  }

  // Solo permitir activar el modo 'drive' si primero hay una cuenta de Google Drive conectada
  if (typeof payload.storageMode === 'string') {
    if (payload.storageMode === 'drive' && !lib.settings.driveAccountName) {
      lib.settings.storageMode = 'local';
    } else {
      lib.settings.storageMode = payload.storageMode === 'drive' ? 'drive' : 'local';
    }
  }

  // Crear automáticamente la carpeta organizada para todas las músicas
  let createdFolderPath = '';
  if (lib.settings.driveFolder) {
    createdFolderPath = getOrganizedDriveFolderPath(lib.settings);
  }
  if (lib.settings.driveAccessToken) {
    const folderId = await ensureGoogleDriveApiFolder(
      lib.settings.driveSubfolderName || 'SSpotify_Musica',
      lib.settings.driveAccessToken,
      lib.settings.driveApiFolderId
    );
    if (folderId) lib.settings.driveApiFolderId = folderId;
  }

  // Actualizar nombre de carpeta en canciones existentes en Drive
  const folderLabel = lib.settings.driveSubfolderName || 'SSpotify_Musica';
  lib.tracks.forEach((t) => {
    if (t.storageMode === 'drive' && !t.driveFolderName) {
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
  const defaultFolderName = libCurrent.settings?.driveSubfolderName || 'SSpotify_Musica';

  return new Promise((resolve) => {
    let resolved = false;
    const finish = (email, folderCustom, tokenCustom) => {
      if (resolved) return;
      resolved = true;
      if (activeAuthServer) {
        try {
          activeAuthServer.close();
        } catch {}
        activeAuthServer = null;
      }

      const finalEmail = (email || '').trim();
      let updatedLib = null;

      if (finalEmail) {
        const lib = loadLibrary();
        if (!lib.settings) lib.settings = {};
        lib.settings.driveAccountName = finalEmail;
        lib.settings.driveSubfolderName = sanitizeFilename(
          (folderCustom || lib.settings.driveSubfolderName || 'SSpotify_Musica').trim()
        );
        if (tokenCustom && tokenCustom.trim()) {
          lib.settings.driveAccessToken = tokenCustom.trim();
        }
        if (!lib.settings.driveFolder) {
          const detected = detectInstalledGoogleDriveRoot();
          if (detected) lib.settings.driveFolder = detected;
        }
        lib.settings.storageMode = 'drive';
        getOrganizedDriveFolderPath(lib.settings);
        saveLibrary(lib);
        updatedLib = lib;

        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      }

      resolve({
        ok: Boolean(finalEmail),
        email: finalEmail,
        library: updatedLib
      });
    };

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');

      if (reqUrl.pathname === '/callback') {
        const email = reqUrl.searchParams.get('email') || '';
        const folder = reqUrl.searchParams.get('folder') || defaultFolderName;
        const token = reqUrl.searchParams.get('token') || '';

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Autenticación Completada — SSpotify</title>
  <style>
    body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center; background: #0e0e11; color: #fff; font-family: 'Segoe UI', system-ui, sans-serif; }
    .card { background: #18181d; border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; padding: 36px; width: 420px; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.6); }
    .check { width: 58px; height: 58px; border-radius: 50%; background: rgba(30,215,96,0.16); color: #1ed760; font-size: 30px; display: flex; align-items: center; justify-content: center; margin: 0 auto 16px; }
    h2 { margin: 0 0 8px; font-size: 21px; }
    p { margin: 0; color: #a8a8b3; font-size: 14px; line-height: 1.5; }
    .sub { margin-top: 16px; padding: 10px 14px; background: rgba(56,189,248,0.12); color: #38bdf8; border-radius: 8px; font-size: 13px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✓</div>
    <h2>¡Google Drive conectado con éxito!</h2>
    <p>Cuenta verificada: <strong>${email.replace(/[<>"']/g, '')}</strong></p>
    <div class="sub">📁 Carpeta organizada activa: Mi unidad / ${folder.replace(/[<>"']/g, '')}</div>
    <p style="margin-top:18px;font-size:12.5px;">Ya puedes cerrar esta pestaña y volver a la aplicación <strong>SSpotify</strong>.</p>
  </div>
  <script>setTimeout(() => { window.close(); }, 1800);</script>
</body>
</html>`);
        finish(email, folder, token);
        return;
      }

      // Página principal de autenticación en el navegador real del usuario (donde Google nunca bloquea por navegador integrado)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Iniciar sesión con Google Drive — SSpotify</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #0b0b0e;
      color: #f5f5f7;
      font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      padding: 20px;
    }
    .auth-card {
      background: #16161b;
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 16px;
      width: 460px;
      max-width: 100%;
      padding: 32px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.65);
    }
    .brand-row {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 14px;
      margin-bottom: 20px;
    }
    .logo-circle {
      width: 44px;
      height: 44px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #23232b;
    }
    .connect-arrows {
      color: #a8a8b3;
      font-size: 18px;
      font-weight: 700;
    }
    h1 {
      font-size: 21px;
      font-weight: 700;
      text-align: center;
      margin: 0 0 6px;
    }
    .subtitle {
      text-align: center;
      font-size: 13.5px;
      color: #a8a8b3;
      margin: 0 0 22px;
      line-height: 1.45;
    }
    .step-box {
      background: #1f1f27;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 12px;
      padding: 14px 16px;
      margin-bottom: 14px;
    }
    .step-label {
      font-size: 11px;
      font-weight: 800;
      color: #38bdf8;
      letter-spacing: 0.5px;
      text-transform: uppercase;
      margin-bottom: 6px;
      display: block;
    }
    .drive-open-btn {
      width: 100%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      background: #ffffff;
      color: #1f1f1f;
      border: none;
      padding: 11px 16px;
      border-radius: 99px;
      font-size: 13.5px;
      font-weight: 700;
      cursor: pointer;
      transition: transform 0.1s;
    }
    .drive-open-btn:hover {
      transform: scale(1.01);
    }
    .drive-status {
      margin-top: 8px;
      font-size: 12px;
      color: #1ed760;
      display: none;
      text-align: center;
      font-weight: 600;
    }
    label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: #c4c4ce;
      margin-bottom: 6px;
    }
    input {
      width: 100%;
      background: #121217;
      border: 1.5px solid rgba(255, 255, 255, 0.15);
      color: #ffffff;
      padding: 11px 13px;
      border-radius: 8px;
      font-size: 14px;
      outline: none;
      margin-bottom: 12px;
    }
    input:focus {
      border-color: #38bdf8;
    }
    .perms {
      font-size: 12.5px;
      color: #a8a8b3;
      margin: 12px 0 20px;
      padding-left: 4px;
      line-height: 1.6;
    }
    .perms div {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .submit-btn {
      width: 100%;
      background: #1ed760;
      color: #050505;
      border: none;
      padding: 13px 20px;
      border-radius: 99px;
      font-size: 14.5px;
      font-weight: 800;
      cursor: pointer;
      transition: filter 0.15s, transform 0.1s;
    }
    .submit-btn:hover {
      filter: brightness(1.08);
      transform: scale(1.01);
    }
  </style>
</head>
<body>
  <div class="auth-card">
    <div class="brand-row">
      <div class="logo-circle">
        <svg viewBox="0 0 24 24" width="24" height="24">
          <path fill="#EA4335" d="M12 5c1.6 0 3 .6 4.1 1.7l3.1-3.1C17.3 1.8 14.8 1 12 1 7.4 1 3.5 3.6 1.6 7.4l3.7 2.8C6.2 7.2 8.9 5 12 5z"/>
          <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.6l3.7 2.9c2.2-2 3.7-5 3.7-8.7z"/>
          <path fill="#FBBC05" d="M5.3 14.8c-.2-.8-.4-1.6-.4-2.5s.2-1.7.4-2.5L1.6 7C.6 9 0 11.2 0 13.5s.6 4.5 1.6 6.5l3.7-2.9z"/>
          <path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3.1 0-5.8-2.1-6.7-5l-3.7 2.8C3.5 20.9 7.4 24 12 24z"/>
        </svg>
      </div>
      <span class="connect-arrows">↔</span>
      <div class="logo-circle" style="color:#1ed760;">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor">
          <path d="M12 2C6.477 2 2 6.477 2 12s4.477 10 10 10 10-4.477 10-10S17.523 2 12 2zm4.586 14.424c-.18.295-.563.387-.857.207-2.35-1.434-5.305-1.76-8.786-.963-.335.077-.67-.133-.746-.469-.077-.336.132-.67.469-.746 3.809-.87 7.076-.496 9.713 1.115.293.18.386.563.207.856z"/>
        </svg>
      </div>
    </div>

    <h1>Conectar Google Drive con SSpotify</h1>
    <p class="subtitle">Autenticación segura desde tu navegador web oficial para evitar bloqueos de seguridad de Google.</p>

    <div class="step-box">
      <span class="step-label">Paso 1 — Verificar sesión en tu navegador</span>
      <button type="button" class="drive-open-btn" id="btnVerifyDrive">
        <svg viewBox="0 0 24 24" width="17" height="17">
          <path fill="#4285F4" d="M12 2L3.5 17h5l8.5-15h-5zm2.2 6.5l-4.2 7.5H22l-3.5-6-4.3-1.5zM2 18l2.5 4h13l2.5-4H2z"/>
        </svg>
        <span>Abrir mi Google Drive y verificar sesión</span>
      </button>
      <div class="drive-status" id="driveVerifiedMsg">✓ Ventana de Google Drive verificada en tu navegador</div>
    </div>

    <form action="/callback" method="GET" id="authForm">
      <div class="step-box">
        <span class="step-label">Paso 2 — Confirmar cuenta y carpeta de música</span>
        <label for="emailInput">Correo de tu cuenta de Google Drive:</label>
        <input type="email" id="emailInput" name="email" required placeholder="tu.correo@gmail.com" autofocus />

        <label for="folderInput">Carpeta automática donde se guardará toda tu música:</label>
        <input type="text" id="folderInput" name="folder" value="${defaultFolderName.replace(/[<>"']/g, '')}" required />
      </div>

      <div class="perms">
        <div>✓ Se creará la carpeta dedicada para organizar todas tus canciones</div>
        <div>✓ 0 MB ocupados en tu disco duro al usar el modo nube</div>
      </div>

      <button type="submit" class="submit-btn">Autorizar y Volver a SSpotify</button>
    </form>
  </div>

  <script>
    document.getElementById('btnVerifyDrive').addEventListener('click', () => {
      window.open('https://drive.google.com/drive/my-drive', '_blank', 'width=940,height=680');
      document.getElementById('driveVerifiedMsg').style.display = 'block';
      document.getElementById('emailInput').focus();
    });
  </script>
</body>
</html>`);
    });

    activeAuthServer = server;
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      shell.openExternal(`http://127.0.0.1:${port}/auth`);
    });

    // Cerrar servidor tras 5 minutos si el usuario no completó el flujo
    setTimeout(() => {
      if (!resolved) finish('', '', '');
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
  lib.settings.driveAccessToken = '';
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
    if (t.storageMode === 'drive' && (!t.filePath || !fs.existsSync(t.filePath))) {
      driveCount++;
    } else if (t.filePath && fs.existsSync(t.filePath)) {
      if (t.storageMode === 'drive') {
        driveCount++;
      } else {
        localCount++;
        try {
          const st = fs.statSync(t.filePath);
          localBytes += st.size;
        } catch {}
      }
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

ipcMain.handle('drive:resolveStreamUrl', async (_event, track) => {
  if (!track) return { ok: false, error: 'Canción inválida' };

  // Si tiene archivo en carpeta de Google Drive montada localmente, reproducir directo
  if (track.filePath && fs.existsSync(track.filePath)) {
    return { ok: true, streamUrl: '', localFilePath: track.filePath };
  }

  const cacheKey = track.id || `${track.artist}-${track.title}`;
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
  if (!driveAccount) {
    return {
      ok: false,
      needAccount: true,
      error: 'Primero debes conectar una cuenta de Google Drive para guardar música ahí.'
    };
  }

  const driveSubfolder = sanitizeFilename(lib.settings?.driveSubfolderName || 'SSpotify_Musica');
  const organizedDriveFolder = getOrganizedDriveFolderPath(lib.settings);
  const driveToken = lib.settings?.driveAccessToken || '';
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

