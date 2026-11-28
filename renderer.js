// Estado global del reproductor y biblioteca
let library = { tracks: [], playlists: [], profile: {} };
let currentFilterPlaylistId = null; // null = Todas las canciones
let searchQueryFilter = '';

let playbackQueue = [];
let currentQueueIndex = -1;
let isShuffle = false;
let repeatMode = 'all'; // 'all' | 'one'

let analyzedItems = [];
let isDownloading = false;
let autoPlayAfterNextDownload = false;
let autoPlayItem = null;

// Estado de nueva portada de playlist y avatar
let pendingNewPlaylistCover = '';
let pendingProfileAvatar = '';

// Estado de SSpotify Jam en tiempo real (0 MB RAM extra vía SSE nativo)
let activeJamRoom = '';
let jamEventSource = null;
let jamIgnoreNextRemoteEvent = false;
let jamPeers = new Set();
let jamPendingSeekSec = 0;

// Estado del tema y visualizador (optimizado para 0% CPU en reposo)
let currentAccentRgb = [30, 215, 96];
let visualizerRafId = null;
let isVisualizerRunning = false;
let lastRenderedSecond = -1;
let lastRenderedDuration = -1;

// Elementos DOM
const audio = document.getElementById('audioPlayer');
const tracksListEl = document.getElementById('tracksList');
const sidebarPlaylistsEl = document.getElementById('sidebarPlaylists');
const sidebarAllTracksBtn = document.getElementById('sidebarAllTracksBtn');
const totalTracksBadge = document.getElementById('totalTracksBadge');
const librarySearchInput = document.getElementById('librarySearchInput');

const currentViewTag = document.getElementById('currentViewTag');
const currentViewTitle = document.getElementById('currentViewTitle');
const currentViewSubtitle = document.getElementById('currentViewSubtitle');
const heroPlaylistImg = document.getElementById('heroPlaylistImg');
const heroFallbackIcon = document.getElementById('heroFallbackIcon');
const btnChangeHeroCover = document.getElementById('btnChangeHeroCover');
const btnShareCurrentPlaylist = document.getElementById('btnShareCurrentPlaylist');
const btnDeleteCurrentPlaylist = document.getElementById('btnDeleteCurrentPlaylist');

// Controles del reproductor
const npCover = document.getElementById('npCover');
const npTitle = document.getElementById('npTitle');
const npArtist = document.getElementById('npArtist');
const btnPlayPause = document.getElementById('btnPlayPause');
const iconPlay = document.getElementById('iconPlay');
const iconPause = document.getElementById('iconPause');
const btnPrev = document.getElementById('btnPrev');
const btnNext = document.getElementById('btnNext');
const btnShuffleToggle = document.getElementById('btnShuffleToggle');
const btnRepeatToggle = document.getElementById('btnRepeatToggle');
const seekSlider = document.getElementById('seekSlider');
const currentTimeText = document.getElementById('currentTimeText');
const totalTimeText = document.getElementById('totalTimeText');
const volumeSlider = document.getElementById('volumeSlider');
const playbackSpeedSelect = document.getElementById('playbackSpeedSelect');
const btnFavCurrent = document.getElementById('btnFavCurrent');

// Elementos del buscador / descargador
const downloadInput = document.getElementById('downloadInput');
const btnClearOmniSearch = document.getElementById('btnClearOmniSearch');
const btnAnalyzeSource = document.getElementById('btnAnalyzeSource');
const searchExploreDefault = document.getElementById('searchExploreDefault');
const analyzedResultsSection = document.getElementById('analyzedResultsSection');
const analyzedCollectionTitle = document.getElementById('analyzedCollectionTitle');
const analyzedCountText = document.getElementById('analyzedCountText');
const topResultCard = document.getElementById('topResultCard');
const analyzedItemsList = document.getElementById('analyzedItemsList');
const chkCreatePlaylist = document.getElementById('chkCreatePlaylist');
const targetPlaylistNameInput = document.getElementById('targetPlaylistNameInput');
const btnToggleSelectAll = document.getElementById('btnToggleSelectAll');
const btnDownloadSelected = document.getElementById('btnDownloadSelected');

const downloadProgressBox = document.getElementById('downloadProgressBox');
const dlStepBadge = document.getElementById('dlStepBadge');
const dlCurrentTitle = document.getElementById('dlCurrentTitle');
const dlPercentText = document.getElementById('dlPercentText');
const dlProgressBar = document.getElementById('dlProgressBar');
const btnCancelDownload = document.getElementById('btnCancelDownload');

// Elementos de Tema
const btnThemeToggle = document.getElementById('btnThemeToggle');
const themePopover = document.getElementById('themePopover');
const customAccentInput = document.getElementById('customAccentInput');

function showToast(msg) {
  const container = document.getElementById('toastContainer');
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  container.appendChild(t);
  setTimeout(() => t.remove(), 3300);
}

function formatDuration(sec) {
  if (!sec || isNaN(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function toFileUrl(filePath) {
  if (!filePath) return '';
  if (filePath.startsWith('http://') || filePath.startsWith('https://')) return filePath;
  const normalized = filePath.replace(/\\/g, '/');
  return encodeURI(`file:///${normalized}`).replace(/#/g, '%23');
}

function hexToRgbArray(hex) {
  const clean = (hex || '#1ed760').replace('#', '');
  if (clean.length !== 6) return [30, 215, 96];
  const num = parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

// ==================== SISTEMA DE TEMAS Y COLORES ====================
function applyAccentColor(hexColor, save = true) {
  const rgb = hexToRgbArray(hexColor);
  currentAccentRgb = rgb;
  document.documentElement.style.setProperty('--sp-accent', hexColor);
  document.documentElement.style.setProperty('--sp-accent-rgb', `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`);

  document.querySelectorAll('.theme-swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-accent')?.toLowerCase() === hexColor.toLowerCase());
  });
  if (customAccentInput) customAccentInput.value = hexColor;
  if (save) localStorage.setItem('sspotify_accent', hexColor);
}

function applySurfaceTheme(surfaceMode, save = true) {
  if (surfaceMode === 'default') {
    document.body.removeAttribute('data-surface');
  } else {
    document.body.setAttribute('data-surface', surfaceMode);
  }
  document.querySelectorAll('.theme-bg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-surface') === surfaceMode);
  });

  // Sincronizar el color de la barra de título nativa de Windows (— □ ✕) con el tema
  const surfaceOverlayMap = {
    default: '#0e0e11',
    oled: '#040405',
    midnight: '#090d16'
  };
  const overlayColor = surfaceOverlayMap[surfaceMode] || '#0e0e11';
  window.soundVault?.setTitleBarOverlay?.({
    color: overlayColor,
    symbolColor: '#a8a8b3'
  });

  if (save) localStorage.setItem('sspotify_surface', surfaceMode);
}

function initSavedTheme() {
  const savedAccent = localStorage.getItem('sspotify_accent') || '#1ed760';
  const savedSurface = localStorage.getItem('sspotify_surface') || 'default';
  applyAccentColor(savedAccent, false);
  applySurfaceTheme(savedSurface, false);
}

btnThemeToggle?.addEventListener('click', (e) => {
  e.stopPropagation();
  themePopover.classList.toggle('hidden');
});

document.addEventListener('click', (e) => {
  if (themePopover && !themePopover.classList.contains('hidden')) {
    if (!e.target.closest('.theme-picker-wrap')) {
      themePopover.classList.add('hidden');
    }
  }
});

document.querySelectorAll('.theme-swatch').forEach((sw) => {
  sw.addEventListener('click', () => {
    const color = sw.getAttribute('data-accent');
    if (color) applyAccentColor(color, true);
  });
});

customAccentInput?.addEventListener('input', (e) => {
  applyAccentColor(e.target.value, true);
});

document.querySelectorAll('.theme-bg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.getAttribute('data-surface') || 'default';
    applySurfaceTheme(mode, true);
  });
});

// ==================== NAVEGACIÓN SPOTIFY ====================
let lastNonLyricsView = 'library';

function switchView(viewName) {
  document.querySelectorAll('.view-section').forEach((s) => s.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
  const btnLyrics = document.getElementById('btnLyricsToggle');

  if (viewName === 'lyrics') {
    lastNonLyricsView = document.getElementById('viewDownloader')?.classList.contains('active')
      ? 'downloader'
      : lastNonLyricsView;
    document.getElementById('viewLyrics')?.classList.add('active');
    btnLyrics?.classList.add('active');
    stopVisualizerLoop();
    const currentTrack = playbackQueue[currentQueueIndex];
    if (currentTrack) {
      loadLyricsForPcTrack(currentTrack);
    }
    return;
  }

  btnLyrics?.classList.remove('active');
  lastNonLyricsView = viewName === 'downloader' ? 'downloader' : 'library';

  if (viewName === 'downloader') {
    document.getElementById('viewDownloader').classList.add('active');
    document.getElementById('quickGoDownloadBtn')?.classList.add('active');
    stopVisualizerLoop();
  } else {
    document.getElementById('viewLibrary').classList.add('active');
    document.getElementById('btnHomeCircle')?.classList.add('active');
    document.getElementById('chipAllSongs')?.classList.add('active');
    if (!audio.paused) startVisualizerLoop();
  }
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const view = btn.getAttribute('data-view');
    if (view === 'library') {
      currentFilterPlaylistId = null;
      renderAll();
    }
    switchView(view);
  });
});

sidebarAllTracksBtn?.addEventListener('click', () => {
  currentFilterPlaylistId = null;
  switchView('library');
  renderAll();
});

document.querySelectorAll('.sp-genre-card').forEach((card) => {
  card.addEventListener('click', () => {
    const q = card.getAttribute('data-quick-search');
    if (q) {
      downloadInput.value = q;
      btnClearOmniSearch.classList.remove('hidden');
      handleAnalyze();
    }
  });
});

// ==================== PERFIL DE USUARIO Y CUENTA ====================
const topProfileAvatar = document.getElementById('topProfileAvatar');
const topProfileName = document.getElementById('topProfileName');
const modalProfile = document.getElementById('modalProfile');
const profileUsernameInput = document.getElementById('profileUsernameInput');
const profileUserIdText = document.getElementById('profileUserIdText');
const profileAvatarPreview = document.getElementById('profileAvatarPreview');
const profileAvatarPlaceholder = document.getElementById('profileAvatarPlaceholder');

function renderProfileUI() {
  const prof = library.profile || { username: 'Usuario', id: 'SSP-0000', avatarPath: '' };
  topProfileName.textContent = prof.username || 'Usuario';
  if (prof.avatarPath) {
    topProfileAvatar.innerHTML = `<img src="${toFileUrl(prof.avatarPath)}" alt="" />`;
  } else {
    topProfileAvatar.textContent = (prof.username || 'U').charAt(0).toUpperCase();
  }
}

document.getElementById('btnOpenProfileModal')?.addEventListener('click', () => {
  const prof = library.profile || {};
  profileUsernameInput.value = prof.username || '';
  profileUserIdText.textContent = prof.id || 'SSP-0000';
  pendingProfileAvatar = prof.avatarPath || '';
  if (pendingProfileAvatar) {
    profileAvatarPreview.src = toFileUrl(pendingProfileAvatar);
    profileAvatarPreview.classList.remove('hidden');
    profileAvatarPlaceholder.classList.add('hidden');
  } else {
    profileAvatarPreview.classList.add('hidden');
    profileAvatarPlaceholder.classList.remove('hidden');
  }
  modalProfile.classList.remove('hidden');
});

document.getElementById('btnCloseProfileModal')?.addEventListener('click', () => {
  modalProfile.classList.add('hidden');
});

document.getElementById('btnPickAvatar')?.addEventListener('click', async () => {
  const res = await window.soundVault.pickImageFile('avatar');
  if (res.ok && res.filePath) {
    pendingProfileAvatar = res.filePath;
    profileAvatarPreview.src = toFileUrl(res.filePath);
    profileAvatarPreview.classList.remove('hidden');
    profileAvatarPlaceholder.classList.add('hidden');
  }
});

document.getElementById('btnSaveProfile')?.addEventListener('click', async () => {
  library = await window.soundVault.updateProfile({
    username: profileUsernameInput.value.trim() || 'Usuario',
    avatarPath: pendingProfileAvatar
  });
  modalProfile.classList.add('hidden');
  renderProfileUI();
  showToast('Perfil actualizado');
});

document.getElementById('btnImportShareCodeNow')?.addEventListener('click', () => {
  const code = document.getElementById('importShareCodeInput')?.value.trim();
  if (!code) {
    showToast('Pega un código SSP-PL:... de tu amigo');
    return;
  }
  modalProfile.classList.add('hidden');
  downloadInput.value = code;
  btnClearOmniSearch.classList.remove('hidden');
  handleAnalyze();
});

// ==================== BIBLIOTECA Y PLAYLISTS (CON FOTO DE PORTADA) ====================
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

function findMatchingLocalTrack(item) {
  if (!item || !Array.isArray(library.tracks)) return null;
  const tTitle = (item.title || '').toLowerCase().trim();
  const exact = library.tracks.find((trk) => (trk.title || '').toLowerCase().trim() === tTitle);
  if (exact) return exact;
  return library.tracks.find((trk) => isSameCanonicalTrack(trk, item)) || null;
}

function getVisibleTracks() {
  let list = [];
  if (currentFilterPlaylistId) {
    const pl = (library.playlists || []).find((p) => p.id === currentFilterPlaylistId);
    if (pl && Array.isArray(pl.trackIds)) {
      const trackMap = new Map((library.tracks || []).map((t) => [t.id, t]));
      list = pl.trackIds.map((id) => trackMap.get(id)).filter(Boolean);
    } else {
      list = [];
    }
  } else {
    list = [...(library.tracks || [])];
  }
  if (searchQueryFilter.trim()) {
    const q = searchQueryFilter.toLowerCase();
    list = list.filter(
      (t) =>
        (t.title && t.title.toLowerCase().includes(q)) ||
        (t.artist && t.artist.toLowerCase().includes(q))
    );
  }
  return list;
}

function renderSidebarPlaylists() {
  sidebarPlaylistsEl.innerHTML = '';
  sidebarAllTracksBtn?.classList.toggle('active', !currentFilterPlaylistId);

  const frag = document.createDocumentFragment();
  (library.playlists || []).forEach((pl) => {
    const btn = document.createElement('button');
    const isFav = pl.id === 'favs';
    btn.className = `playlist-item-btn ${currentFilterPlaylistId === pl.id ? 'active' : ''}`;

    const coverContent = pl.coverPath
      ? `<img src="${toFileUrl(pl.coverPath)}" loading="lazy" decoding="async" alt="" />`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M9 18V5l12-2v13"></path>
          <circle cx="6" cy="18" r="3"></circle>
          <circle cx="18" cy="16" r="3"></circle>
        </svg>`;

    btn.innerHTML = `
      <div class="sp-lib-cover ${isFav && !pl.coverPath ? 'fav-gradient' : ''}">
        ${coverContent}
      </div>
      <div class="sp-lib-meta">
        <div class="sp-lib-name">${pl.name}</div>
        <div class="sp-lib-sub">Playlist • ${pl.trackIds.length} canciones</div>
      </div>
    `;
    btn.addEventListener('click', () => {
      currentFilterPlaylistId = pl.id;
      switchView('library');
      renderAll();
    });
    frag.appendChild(btn);
  });
  sidebarPlaylistsEl.appendChild(frag);
}

function updatePlayingRowHighlight() {
  const currentTrack = playbackQueue[currentQueueIndex];
  const currentId = currentTrack ? currentTrack.id : null;
  const rows = tracksListEl.querySelectorAll('.track-row');
  rows.forEach((row) => {
    const rowId = row.getAttribute('data-track-id');
    const idx = row.getAttribute('data-idx');
    const isPlayingThis = rowId === currentId;
    row.classList.toggle('playing', isPlayingThis);
    const numEl = row.querySelector('.track-num');
    if (numEl) {
      numEl.textContent = isPlayingThis ? '▶' : String(Number(idx) + 1);
    }
  });
}

let cachedVisibleTracks = [];

let draggedRowIdx = null;

async function moveTrackPosition(fromIdx, toIdx) {
  if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
  const visible = getVisibleTracks();
  if (fromIdx >= visible.length || toIdx >= visible.length) return;

  if (currentFilterPlaylistId) {
    const pl = (library.playlists || []).find((p) => p.id === currentFilterPlaylistId);
    if (!pl || !Array.isArray(pl.trackIds)) return;
    const [moved] = pl.trackIds.splice(fromIdx, 1);
    pl.trackIds.splice(toIdx, 0, moved);
    renderTracksTable();
    try {
      const updatedLib = await window.soundVault.reorderPlaylistTracks({
        playlistId: currentFilterPlaylistId,
        fromIndex: fromIdx,
        toIndex: toIdx
      });
      if (updatedLib) {
        library = updatedLib;
        renderTracksTable();
      }
    } catch {}
    showToast(`Posición actualizada (${toIdx + 1})`);
  } else if (!searchQueryFilter.trim()) {
    if (!Array.isArray(library.tracks)) return;
    const [moved] = library.tracks.splice(fromIdx, 1);
    library.tracks.splice(toIdx, 0, moved);
    renderTracksTable();
    try {
      const updatedLib = await window.soundVault.reorderLibraryTracks({
        fromIndex: fromIdx,
        toIndex: toIdx
      });
      if (updatedLib) {
        library = updatedLib;
        renderTracksTable();
      }
    } catch {}
    showToast(`Posición actualizada (${toIdx + 1})`);
  } else {
    showToast('Para cambiar el orden, borra primero la búsqueda de texto');
  }
}

function renderTracksTable() {
  totalTracksBadge.textContent = (library.tracks || []).length;

  if (currentFilterPlaylistId) {
    const pl = library.playlists.find((p) => p.id === currentFilterPlaylistId);
    currentViewTag.textContent = 'PLAYLIST OFFLINE';
    currentViewTitle.textContent = pl ? pl.name : 'Playlist';
    currentViewSubtitle.textContent =
      pl?.description || `${pl ? pl.trackIds.length : 0} canciones listas para escuchar sin conexión`;

    btnChangeHeroCover.classList.remove('hidden');
    btnShareCurrentPlaylist.classList.remove('hidden');
    document.getElementById('btnSyncPlaylistBoth')?.classList.remove('hidden');

    if (pl && pl.coverPath) {
      heroPlaylistImg.src = toFileUrl(pl.coverPath);
      heroPlaylistImg.classList.remove('hidden');
      heroFallbackIcon.classList.add('hidden');
    } else {
      heroPlaylistImg.classList.add('hidden');
      heroFallbackIcon.classList.remove('hidden');
    }

    if (pl && pl.id !== 'favs') {
      btnDeleteCurrentPlaylist.classList.remove('hidden');
    } else {
      btnDeleteCurrentPlaylist.classList.add('hidden');
    }
  } else {
    currentViewTag.textContent = 'BIBLIOTECA MP3 • OFFLINE';
    currentViewTitle.textContent = 'Todas las Canciones';
    currentViewSubtitle.textContent = `${(library.tracks || []).length} canciones guardadas en tu equipo a 320kbps.`;
    heroPlaylistImg.classList.add('hidden');
    heroFallbackIcon.classList.remove('hidden');
    btnChangeHeroCover.classList.add('hidden');
    btnShareCurrentPlaylist.classList.add('hidden');
    document.getElementById('btnSyncPlaylistBoth')?.classList.add('hidden');
    btnDeleteCurrentPlaylist.classList.add('hidden');
  }

  const visible = getVisibleTracks();
  cachedVisibleTracks = visible;
  tracksListEl.innerHTML = '';

  if (visible.length === 0) {
    tracksListEl.innerHTML = `
      <div class="empty-state">
        <p>Aún no hay canciones en esta lista.</p>
        <button class="sp-btn-green" id="emptyGoDownloadBtn">Buscar canciones o pegar link de Spotify</button>
      </div>
    `;
    document.getElementById('emptyGoDownloadBtn')?.addEventListener('click', () => {
      switchView('downloader');
      downloadInput.focus();
    });
    return;
  }

  const currentTrack = playbackQueue[currentQueueIndex];
  const frag = document.createDocumentFragment();

  visible.forEach((track, idx) => {
    const row = document.createElement('div');
    const isPlayingThis = currentTrack && currentTrack.id === track.id;
    row.className = `track-row ${isPlayingThis ? 'playing' : ''}`;
    row.setAttribute('data-track-id', track.id);
    row.setAttribute('data-idx', String(idx));
    row.setAttribute('draggable', 'true');

    row.addEventListener('dragstart', (e) => {
      if (e.target.closest('button') || e.target.closest('select') || e.target.closest('input')) {
        e.preventDefault();
        return;
      }
      draggedRowIdx = idx;
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(idx));
    });

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY, {
        title: track.title,
        artist: track.artist,
        trackId: track.id,
        localTrack: track
      });
    });

    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      document.querySelectorAll('.track-row').forEach((r) => {
        r.classList.remove('drag-over-top', 'drag-over-bottom', 'dragging');
      });
      draggedRowIdx = null;
    });

    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (draggedRowIdx === null || draggedRowIdx === idx) return;
      e.dataTransfer.dropEffect = 'move';

      const rect = row.getBoundingClientRect();
      const midpoint = rect.top + rect.height / 2;
      const isTop = e.clientY < midpoint;
      row.classList.toggle('drag-over-top', isTop);
      row.classList.toggle('drag-over-bottom', !isTop);
    });

    row.addEventListener('dragleave', () => {
      row.classList.remove('drag-over-top', 'drag-over-bottom');
    });

    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-over-top', 'drag-over-bottom');
      if (draggedRowIdx === null || draggedRowIdx === idx) return;

      const rect = row.getBoundingClientRect();
      const midpoint = rect.top + rect.height / 2;
      const isTop = e.clientY < midpoint;
      let targetIdx = isTop ? idx : idx + 1;
      if (draggedRowIdx < targetIdx) targetIdx--;

      moveTrackPosition(draggedRowIdx, targetIdx);
    });

    const coverHtml = track.coverPath
      ? `<img src="${toFileUrl(track.coverPath)}" loading="lazy" decoding="async" alt="" />`
      : `<span>♫</span>`;

    const playlistOptions = (library.playlists || [])
      .map((p) => {
        const inPl = p.trackIds.includes(track.id);
        return `<option value="${p.id}">${inPl ? '✓ ' : '+ '}${p.name}</option>`;
      })
      .join('');

    const isDrive = track.storageMode === 'drive';
    const isBoth = track.storageMode === 'both';
    const folderLabel = track.driveFolderName || library.settings?.driveSubfolderName || 'SSpotify_Musica';
    const storageBadge = isBoth
      ? `<span class="track-storage-badge is-both" title="Guardada en tu PC (Offline) y respaldada en Google Drive">🔄 Ambos</span>`
      : isDrive
        ? `<span class="track-storage-badge is-drive" title="Guardada en carpeta '${folderLabel}' de Google Drive (Requiere internet)">☁️ Drive / ${folderLabel}</span>`
        : `<span class="track-storage-badge is-local" title="Guardada en tu PC (Disponible sin internet)">💾 Local</span>`;

    const convertBtnHtml = isBoth
      ? `<button class="row-icon-btn btn-move-drive" title="Liberar espacio local y dejar solo en Google Drive">☁️</button>`
      : isDrive && !track.filePath
        ? `<button class="row-icon-btn btn-make-both" title="Tener en ambos (PC Offline + Google Drive)">🔄</button><button class="row-icon-btn btn-make-local" title="Descargar MP3 solo a tu PC">💾</button>`
        : `<button class="row-icon-btn btn-make-both" title="Tener en ambos (PC Offline + Google Drive)">🔄</button><button class="row-icon-btn btn-move-drive" title="Mover a Google Drive y liberar espacio en tu PC">☁️</button>`;

    row.innerHTML = `
      <div class="track-num">${isPlayingThis ? '▶' : idx + 1}</div>
      <div class="track-main">
        <div class="track-thumb">${coverHtml}</div>
        <div class="track-title-text" title="${track.title}">${track.title}</div>
      </div>
      <div class="track-artist-col" title="${track.artist}">
        <span>${track.artist}</span>
        ${storageBadge}
      </div>
      <div class="track-actions-col">
        <button class="btn-move-track-up" title="Subir posición (mover arriba)">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5">
            <polyline points="18 15 12 9 6 15"></polyline>
          </svg>
        </button>
        <button class="btn-move-track-down" title="Bajar posición (mover abajo)">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <select class="playlist-Assign-select" title="Añadir o quitar de una Playlist">
          <option value="">+ Playlist</option>
          ${playlistOptions}
        </select>
        ${convertBtnHtml}
        ${
          track.filePath
            ? `<button class="row-icon-btn btn-folder" title="Mostrar archivo MP3 en carpeta">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                </svg>
              </button>`
            : ''
        }
        <button class="row-icon-btn danger btn-delete" title="Eliminar canción">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
            <path d="M10 11v6"></path>
            <path d="M14 11v6"></path>
          </svg>
        </button>
      </div>
    `;

    frag.appendChild(row);
  });

  tracksListEl.appendChild(frag);
}

// Cambiar foto de portada de la playlist actual desde el Hero
btnChangeHeroCover?.addEventListener('click', async () => {
  if (!currentFilterPlaylistId) return;
  const res = await window.soundVault.pickImageFile('plcover');
  if (res.ok && res.filePath) {
    library = await window.soundVault.setPlaylistCover({
      playlistId: currentFilterPlaylistId,
      coverPath: res.filePath
    });
    renderAll();
    showToast('Foto de portada de la playlist actualizada');
  }
});

// Compartir playlist actual con amigo (genera código SSP-PL:...)
btnShareCurrentPlaylist?.addEventListener('click', async () => {
  if (!currentFilterPlaylistId) return;
  const res = await window.soundVault.exportPlaylistCode(currentFilterPlaylistId);
  if (!res.ok) {
    showToast(res.error || 'No se pudo exportar la playlist');
    return;
  }
  try {
    await navigator.clipboard.writeText(res.code);
    showToast(`¡Código de "${res.playlistName}" copiado! Pégalo a tu amigo por chat.`);
  } catch {
    prompt('Copia este código y pásalo a tu amigo:', res.code);
  }
});

// Delegación de eventos única en tracksListEl
tracksListEl.addEventListener('click', async (e) => {
  const row = e.target.closest('.track-row');
  if (!row) return;

  const idx = Number(row.getAttribute('data-idx'));
  const track = cachedVisibleTracks[idx];
  if (!track) return;

  if (e.target.closest('.btn-move-track-up')) {
    e.stopPropagation();
    if (idx > 0) moveTrackPosition(idx, idx - 1);
    return;
  }

  if (e.target.closest('.btn-move-track-down')) {
    e.stopPropagation();
    if (idx < cachedVisibleTracks.length - 1) moveTrackPosition(idx, idx + 1);
    return;
  }

  if (e.target.closest('.btn-folder')) {
    window.soundVault.showInExplorer(track.filePath);
    return;
  }

  if (e.target.closest('.btn-move-drive')) {
    if (!library.settings?.driveAccountName) {
      showToast('⚠️ Primero conecta tu cuenta de Google Drive para crear la carpeta y guardar tus músicas.');
      openDriveSettingsModal(true);
      return;
    }
    const res = await window.soundVault.freeLocalSpace({ trackId: track.id });
    if (res.ok && res.library) {
      library = res.library;
      renderAll();
      showToast(
        `☁️ "${track.title}" guardada en carpeta "${res.folderName || 'SSpotify_Musica'}" de Drive (${res.freedMB} MB liberados)`
      );
    }
    return;
  }

  if (e.target.closest('.btn-make-both')) {
    const account = (library.settings?.driveAccountName || '').trim();
    if (!account) {
      showToast('⚠️ Primero inicia sesión con tu cuenta de Google Drive');
      openDriveSettingsModal(true);
      return;
    }
    showToast(`🔄 Guardando "${track.title}" en Ambos (PC + Google Drive)...`);
    const res = await window.soundVault.syncDualMode({ trackId: track.id });
    if (res && res.ok && res.library) {
      library = res.library;
      renderAll();
      showToast(`✅ "${track.title}" guardada en tu PC (Offline) y respaldada en Google Drive`);
    } else {
      showToast(res?.error || 'No se pudo sincronizar en ambos');
    }
    return;
  }

  if (e.target.closest('.btn-make-local')) {
    showToast(`💾 Descargando "${track.title}" localmente para escuchar sin internet...`);
    triggerBatchDownload(
      [
        {
          title: track.title,
          artist: track.artist,
          duration: track.duration || 0,
          url: track.sourceUrl || '',
          searchQuery: track.searchQuery || `${track.artist} - ${track.title} audio`,
          thumbnail: track.coverPath || ''
        }
      ],
      'local'
    );
    return;
  }

  if (e.target.closest('.btn-delete')) {
    const confirmDelete = confirm(
      `¿Quieres eliminar "${track.title}" también de tu carpeta de archivos MP3?`
    );
    library = await window.soundVault.deleteTrack({
      trackId: track.id,
      deleteFile: confirmDelete
    });
    renderAll();
    showToast('Canción eliminada');
    return;
  }

  if (e.target.closest('select')) {
    return;
  }

  startPlaybackFromList(cachedVisibleTracks, idx);
});

tracksListEl.addEventListener('change', async (e) => {
  const selectEl = e.target.closest('.playlist-Assign-select');
  if (!selectEl) return;
  const row = selectEl.closest('.track-row');
  if (!row) return;
  const trackId = row.getAttribute('data-track-id');
  const playlistId = selectEl.value;
  if (!playlistId || !trackId) return;

  library = await window.soundVault.toggleTrackInPlaylist({
    playlistId,
    trackId
  });
  renderAll();
  showToast('Playlist actualizada');
});

function renderAll() {
  renderProfileUI();
  renderDriveStatusUI();
  renderSidebarPlaylists();
  renderTracksTable();
  updateFavButtonState();
  if (analyzedItems.length > 0) {
    renderAnalyzedItems();
  }
}

// ==================== REPRODUCTOR DE AUDIO + SMART VOLUME (-16 LUFS) & VISUALIZADOR ====================
let audioCtx = null;
let analyser = null;
let loudnessAnalyser = null;
let compressorNode = null;
let makeupGainNode = null;
let userVolumeGainNode = null;
let visualizerDataArray = null;
let loudnessTimeDomain = null;
let loudnessTimerId = null;
let isSmartVolumeEnabled = localStorage.getItem('sspotify_smart_volume') !== 'false';
let currentMasterVolume = parseFloat(localStorage.getItem('sspotify_saved_volume') || '0.9');
if (!Number.isFinite(currentMasterVolume) || currentMasterVolume < 0 || currentMasterVolume > 1) {
  currentMasterVolume = 0.9;
}

const TARGET_DBFS = -16.0;
const GAIN_CACHE_KEY = 'sspotify_track_norm_gains_v2';
let trackGainCache = {};
try {
  trackGainCache = JSON.parse(localStorage.getItem(GAIN_CACHE_KEY) || '{}') || {};
} catch {
  trackGainCache = {};
}
let activeNormTrackKey = '';
let activeNormEmaDb = null;
let activeNormSamples = 0;

function persistTrackGain(trackKey, gainVal) {
  if (!trackKey || !Number.isFinite(gainVal)) return;
  try {
    trackGainCache[trackKey] = Math.round(gainVal * 1000) / 1000;
    const keys = Object.keys(trackGainCache);
    if (keys.length > 400) {
      keys.slice(0, keys.length - 400).forEach((k) => delete trackGainCache[k]);
    }
    localStorage.setItem(GAIN_CACHE_KEY, JSON.stringify(trackGainCache));
  } catch {}
}

function setMasterVolume(vol) {
  const clamped = Math.max(0, Math.min(1, Number(vol) || 0));
  currentMasterVolume = clamped;
  if (audioCtx && userVolumeGainNode) {
    audio.volume = 1.0;
    userVolumeGainNode.gain.setTargetAtTime(clamped, audioCtx.currentTime, 0.02);
  } else {
    audio.volume = clamped;
  }
}

function resetAutoLevelForTrack(trackKey) {
  activeNormTrackKey = trackKey || '';
  activeNormEmaDb = null;
  activeNormSamples = 0;
  if (!audioCtx || !makeupGainNode) return;
  const cachedGain = isSmartVolumeEnabled && activeNormTrackKey && Number.isFinite(trackGainCache[activeNormTrackKey])
    ? Math.max(0.28, Math.min(2.8, trackGainCache[activeNormTrackKey]))
    : 1.0;
  makeupGainNode.gain.setTargetAtTime(cachedGain, audioCtx.currentTime, 0.08);
}

function runAutoLevelStep() {
  if (!audioCtx || !loudnessAnalyser || !makeupGainNode || !loudnessTimeDomain) return;
  if (!isSmartVolumeEnabled || audio.paused || audio.ended) return;

  loudnessAnalyser.getFloatTimeDomainData(loudnessTimeDomain);
  let sumSq = 0;
  for (let i = 0; i < loudnessTimeDomain.length; i++) {
    const s = loudnessTimeDomain[i];
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / loudnessTimeDomain.length);
  if (rms < 1e-4) return;
  const rmsDb = 20 * Math.log10(rms);
  // Ignorar intros casi en silencio para no inflar el volumen antes del beat
  if (rmsDb < -42) return;

  activeNormEmaDb = activeNormEmaDb === null ? rmsDb : (activeNormEmaDb * 0.82 + rmsDb * 0.18);
  activeNormSamples++;

  const desiredGain = Math.max(0.28, Math.min(2.8, Math.pow(10, (TARGET_DBFS - activeNormEmaDb) / 20)));
  makeupGainNode.gain.setTargetAtTime(desiredGain, audioCtx.currentTime, 0.45);

  if (activeNormTrackKey && activeNormSamples >= 10 && activeNormSamples % 8 === 0) {
    persistTrackGain(activeNormTrackKey, desiredGain);
  }
}

function applySmartVolumeSettings() {
  if (!audioCtx || !compressorNode || !makeupGainNode) return;
  const now = audioCtx.currentTime;
  if (isSmartVolumeEnabled) {
    // Limitador de seguridad transparente para evitar saturación al nivelar a -16 dBFS
    compressorNode.threshold.setValueAtTime(-2.0, now);
    compressorNode.knee.setValueAtTime(6, now);
    compressorNode.ratio.setValueAtTime(12, now);
    compressorNode.attack.setValueAtTime(0.002, now);
    compressorNode.release.setValueAtTime(0.15, now);
    const cachedGain = activeNormTrackKey && Number.isFinite(trackGainCache[activeNormTrackKey])
      ? Math.max(0.28, Math.min(2.8, trackGainCache[activeNormTrackKey]))
      : 1.0;
    makeupGainNode.gain.setTargetAtTime(cachedGain, now, 0.08);
  } else {
    // Paso transparente 1:1 sin modificar los decibeles originales
    compressorNode.threshold.setValueAtTime(0, now);
    compressorNode.ratio.setValueAtTime(1, now);
    makeupGainNode.gain.setTargetAtTime(1.0, now, 0.08);
  }
}

function initVisualizer() {
  if (audioCtx) return;
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const source = audioCtx.createMediaElementSource(audio);

    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 64;
    visualizerDataArray = new Uint8Array(analyser.frequencyBinCount);

    loudnessAnalyser = audioCtx.createAnalyser();
    loudnessAnalyser.fftSize = 2048;
    loudnessTimeDomain = new Float32Array(loudnessAnalyser.fftSize);

    makeupGainNode = audioCtx.createGain();
    compressorNode = audioCtx.createDynamicsCompressor();
    userVolumeGainNode = audioCtx.createGain();

    // Mantener audio.volume en 1.0 para que el analizador mida el volumen real de la canción y el slider actúe al final
    audio.volume = 1.0;
    userVolumeGainNode.gain.setValueAtTime(currentMasterVolume, audioCtx.currentTime);

    applySmartVolumeSettings();

    // Flujo: Fuente -> Analizador (RMS crudo) -> Auto-Gain (-16 dBFS) -> Limitador -> Volumen Usuario -> Salida
    source.connect(analyser);
    analyser.connect(loudnessAnalyser);
    loudnessAnalyser.connect(makeupGainNode);
    makeupGainNode.connect(compressorNode);
    compressorNode.connect(userVolumeGainNode);
    userVolumeGainNode.connect(audioCtx.destination);

    if (!loudnessTimerId) {
      loudnessTimerId = setInterval(runAutoLevelStep, 250);
    }
  } catch (err) {
    console.warn('No se pudo inicializar Web Audio Context:', err);
  }
}

function startVisualizerLoop() {
  if (isVisualizerRunning || !analyser) return;
  const viewLib = document.getElementById('viewLibrary');
  if (!viewLib || !viewLib.classList.contains('active')) return;

  const canvas = document.getElementById('visualizerCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const bufferLength = analyser.frequencyBinCount;

  isVisualizerRunning = true;

  function renderFrame() {
    if (!isVisualizerRunning) return;
    visualizerRafId = requestAnimationFrame(renderFrame);
    analyser.getByteFrequencyData(visualizerDataArray);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const [r, g, b] = currentAccentRgb;
    const barWidth = (canvas.width / bufferLength) * 1.5;
    let x = 0;
    for (let i = 0; i < bufferLength; i++) {
      const val = visualizerDataArray[i] / 255;
      const barHeight = val * canvas.height * 0.75;
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${0.25 + val * 0.65})`;
      ctx.fillRect(x, canvas.height - barHeight, barWidth - 2, barHeight);
      x += barWidth;
    }
  }
  renderFrame();
}

function stopVisualizerLoop() {
  isVisualizerRunning = false;
  if (visualizerRafId) {
    cancelAnimationFrame(visualizerRafId);
    visualizerRafId = null;
  }
}

function startPlaybackFromList(list, index, fromRemoteJam = false) {
  if (!list || !list.length) return;
  // Reproducir desde una lista/playlist cancela el modo "recomendados"
  recommendationRequestToken++;
  recommendationSeed = null;
  playbackQueue = [...list];
  currentQueueIndex = index;
  playCurrentQueueItem(fromRemoteJam);
}

let playRequestToken = 0;
let consecutivePlayFailures = 0;

// Si una canción no se puede reproducir, pasa automáticamente a la siguiente (máx. 5 seguidas)
function skipAfterFailure(reason) {
  consecutivePlayFailures++;
  if (consecutivePlayFailures > 5 || playbackQueue.length < 2) {
    consecutivePlayFailures = 0;
    if (reason) showToast(reason);
    return;
  }
  playNext();
}

async function playCurrentQueueItem(fromRemoteJam = false) {
  const track = playbackQueue[currentQueueIndex];
  if (!track) return;

  const myToken = ++playRequestToken;
  const isStale = () => myToken !== playRequestToken;

  initVisualizer();
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume();
  }

  // Detener inmediatamente la canción anterior para que el skip siempre se note
  try {
    audio.pause();
  } catch {}

  npTitle.textContent = track.title;
  npArtist.textContent = track.artist;
  const coverSrc = track.coverPath ? toFileUrl(track.coverPath) : track.thumbnailUrl || '';
  npCover.innerHTML = coverSrc
    ? `<img src="${coverSrc}" decoding="async" alt="" />`
    : `<span>♫</span>`;

  updatePlayingRowHighlight();
  updateFavButtonState();
  if (document.getElementById('viewLyrics')?.classList.contains('active')) {
    loadLyricsForPcTrack(track);
  } else {
    resetPcLyricsViewForTrack(track);
  }

  const needsStream = (track.storageMode === 'drive' || track.isRecommended) && !track.filePath;

  if (needsStream) {
    if (!navigator.onLine) {
      showToast('⚠️ Sin internet: esta canción se reproduce desde la nube y necesitas internet.');
      return;
    }
    npArtist.textContent = `${track.artist} • ${track.isRecommended ? '✨ Recomendado' : '☁️ Conectando con Google Drive...'}`;
    let res;
    try {
      res = await window.soundVault.resolveDriveStreamUrl(track);
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    if (isStale()) return;
    if (!res.ok) {
      npArtist.textContent = `${track.artist} • ⚠️ No disponible`;
      skipAfterFailure(`⚠️ ${res.error || 'No se pudo reproducir esta canción'}`);
      return;
    }
    const targetSrc = res.localFilePath ? toFileUrl(res.localFilePath) : res.streamUrl;
    if (targetSrc.startsWith('http')) audio.crossOrigin = 'anonymous';
    else audio.removeAttribute('crossorigin');
    audio.src = targetSrc;
    npArtist.textContent = `${track.artist} • ${track.isRecommended ? '✨ Recomendado' : '☁️ Google Drive'}`;
  } else {
    if (!track.filePath) {
      skipAfterFailure('⚠️ Archivo de la canción no encontrado');
      return;
    }
    audio.removeAttribute('crossorigin');
    audio.src = toFileUrl(track.filePath);
  }

  resetAutoLevelForTrack(track.id || `${track.artist}-${track.title}`);
  audio.playbackRate = parseFloat(playbackSpeedSelect.value || '1');
  if (jamPendingSeekSec > 0) {
    audio.currentTime = jamPendingSeekSec;
    jamPendingSeekSec = 0;
  }
  pcStreamRecoveryCount = 0;
  audio.play().then(
    () => {
      consecutivePlayFailures = 0;
    },
    (err) => {
      // Un play() interrumpido por otro skip rápido no es un error real
      if (isStale() || err.name === 'AbortError') return;
      skipAfterFailure(`No se pudo reproducir el archivo: ${err.message}`);
    }
  );

  if (activeJamRoom && !fromRemoteJam) {
    broadcastJamTrackState('track-change');
  }
}

let pcStreamRecoveryCount = 0;
let pcPendingRecoverySeekSec = null;
let lastPresenceSyncTime = 0;

function syncDesktopPresenceAndMediaSession(force = false) {
  const now = Date.now();
  if (!force && now - lastPresenceSyncTime < 4500) return;
  lastPresenceSyncTime = now;

  const track = playbackQueue[currentQueueIndex] || null;
  const isPlaying = Boolean(track && !audio.paused && audio.src);
  const title = track?.title || '';
  const artist = track?.artist || '';
  const dur =
    Number.isFinite(audio.duration) && audio.duration > 0
      ? Math.floor(audio.duration)
      : Number(track?.duration) || 0;
  const cur = Number.isFinite(audio.currentTime) ? Math.floor(audio.currentTime) : 0;
  const coverSrc = track?.coverPath
    ? toFileUrl(track.coverPath)
    : track?.thumbnailUrl || track?.thumbnail || '';

  // 1. Título dinámico del documento/ventana (para programas tipo Discord que leen el título de SSpotify.exe)
  const artistInTitle =
    title && artist && title.toLowerCase().includes(artist.toLowerCase());
  const display = title
    ? artist && !artistInTitle
      ? `${title} - ${artist}`
      : title
    : '';
  document.title = !display
    ? 'SSpotify — Reproductor & Descargador MP3 Offline'
    : isPlaying
      ? `${display} • SSpotify`
      : `⏸ ${display} • SSpotify`;

  // 2. Windows System Media Transport Controls (SMTC / MediaSession API)
  if ('mediaSession' in navigator) {
    try {
      if (track && typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: title || 'SSpotify',
          artist: artist || 'SSpotify',
          album: 'SSpotify',
          artwork: coverSrc
            ? [{ src: coverSrc, sizes: '512x512', type: 'image/jpeg' }]
            : []
        });
      }
      navigator.mediaSession.playbackState = !track
        ? 'none'
        : isPlaying
          ? 'playing'
          : 'paused';
      if (
        track &&
        dur > 0 &&
        typeof navigator.mediaSession.setPositionState === 'function'
      ) {
        navigator.mediaSession.setPositionState({
          duration: Math.max(1, dur),
          playbackRate: Number(audio.playbackRate) || 1,
          position: Math.max(0, Math.min(cur, dur))
        });
      }
    } catch {}
  }

  // 3. Notificar al proceso principal (Discord Rich Presence IPC + Título de ventana + API local :4848/api/now-playing)
  const coverFileName = track?.coverPath
    ? String(track.coverPath).split(/[\\/]/).pop()
    : '';
  const ytMatch = String(track?.sourceUrl || track?.url || '').match(
    /(?:v=|youtu\.be\/|\/shorts\/)([A-Za-z0-9_-]{11})/
  );
  const ytThumbUrl = ytMatch ? `https://i.ytimg.com/vi/${ytMatch[1]}/hqdefault.jpg` : '';
  const remoteCoverUrl =
    (track?.thumbnailUrl && /^https?:\/\//i.test(track.thumbnailUrl) && track.thumbnailUrl) ||
    (track?.thumbnail && /^https?:\/\//i.test(track.thumbnail) && track.thumbnail) ||
    (track?.coverPath && /^https?:\/\//i.test(track.coverPath) && track.coverPath) ||
    ytThumbUrl ||
    '';

  window.soundVault?.updatePresence?.({
    playing: isPlaying,
    trackId: track?.id || '',
    title,
    artist,
    sourceUrl: track?.sourceUrl || track?.url || '',
    coverUrl: remoteCoverUrl,
    coverFileName,
    currentTime: cur,
    duration: dur
  });
}

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', () => {
      if (audio.paused) togglePlay();
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      if (!audio.paused) togglePlay();
    });
    navigator.mediaSession.setActionHandler('previoustrack', () => playPrev());
    navigator.mediaSession.setActionHandler('nexttrack', () => playNext());
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (details && Number.isFinite(details.seekTime) && isFinite(audio.duration)) {
        audio.currentTime = Math.max(0, Math.min(details.seekTime, audio.duration));
        syncDesktopPresenceAndMediaSession(true);
      }
    });
  } catch {}
}

audio.addEventListener('loadedmetadata', () => {
  if (pcPendingRecoverySeekSec !== null && isFinite(audio.duration) && audio.duration > 0) {
    const t = Math.max(0, Math.min(pcPendingRecoverySeekSec, Math.max(0, audio.duration - 0.15)));
    pcPendingRecoverySeekSec = null;
    try { audio.currentTime = t; } catch {}
  }
  syncDesktopPresenceAndMediaSession(true);
});

audio.addEventListener('error', async () => {
  if (!audio.src || audio.src === window.location.href) return;
  const track = playbackQueue[currentQueueIndex];
  const isRemoteStream = track && ((track.storageMode === 'drive' || track.isRecommended) && !track.filePath);
  if (isRemoteStream && pcStreamRecoveryCount < 1 && navigator.onLine) {
    pcStreamRecoveryCount++;
    const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const tokenAtErr = playRequestToken;
    try {
      const fresh = await window.soundVault.resolveDriveStreamUrl(track, { forceRefresh: true });
      if (tokenAtErr !== playRequestToken) return;
      if (fresh?.ok && (fresh.localFilePath || fresh.streamUrl)) {
        pcPendingRecoverySeekSec = resumeAt;
        audio.src = fresh.localFilePath ? toFileUrl(fresh.localFilePath) : fresh.streamUrl;
        audio.playbackRate = parseFloat(playbackSpeedSelect.value || '1');
        audio.play().catch(() => {});
        return;
      }
    } catch {}
  }
  skipAfterFailure('⚠️ No se pudo cargar la canción, pasando a la siguiente...');
});

// Cola de recomendaciones: la canción buscada + canciones "recomendadas" (no la playlist/biblioteca)
function localTrackMatchingTitle(title, artist = '') {
  return findMatchingLocalTrack({ title, artist });
}

async function startPlaybackWithRecommendations(seedTrack, seedItem = {}) {
  const queueToken = ++recommendationRequestToken;
  playbackQueue = [seedTrack];
  currentQueueIndex = 0;
  recommendationSeed = {
    title: seedTrack.title,
    artist: seedTrack.artist,
    url: seedItem.url || seedTrack.sourceUrl || ''
  };
  playCurrentQueueItem();

  const res = await window.soundVault
    .getRecommendations({ ...recommendationSeed })
    .catch(() => ({ ok: false, items: [] }));
  if (queueToken !== recommendationRequestToken) return;
  if (!res.ok || !res.items.length) return;

  const current = playbackQueue[currentQueueIndex];
  const recs = res.items.map((r) => findMatchingLocalTrack(r) || r);
  playbackQueue = [...playbackQueue.slice(0, currentQueueIndex + 1), ...recs];
  if (current) currentQueueIndex = playbackQueue.findIndex((t) => t.id === current.id);
  showToast('✨ Siguiente: canciones recomendadas para ti');
}

let recommendationRequestToken = 0;
let recommendationSeed = null;
let loadingMoreRecommendations = false;

async function appendMoreRecommendations() {
  if (loadingMoreRecommendations || !recommendationSeed) return false;
  loadingMoreRecommendations = true;
  try {
    const last = playbackQueue[playbackQueue.length - 1];
    const res = await window.soundVault.getRecommendations({
      title: last?.title || recommendationSeed.title,
      artist: last?.artist || recommendationSeed.artist,
      url: last?.sourceUrl || '',
      excludeTitles: playbackQueue.map((t) => t.title)
    });
    if (res.ok && res.items.length) {
      const mapped = res.items.map((r) => findMatchingLocalTrack(r) || r);
      const fresh = mapped.filter(
        (r) => !playbackQueue.some((q) => q.id === r.id || isSameCanonicalTrack(q, r))
      );
      if (fresh.length) {
        playbackQueue = [...playbackQueue, ...fresh];
        return true;
      }
    }
  } catch {}
  finally {
    loadingMoreRecommendations = false;
  }
  return false;
}

function updateFavButtonState() {
  const track = playbackQueue[currentQueueIndex];
  const favPl = (library.playlists || []).find((p) => p.id === 'favs');
  if (track && favPl && favPl.trackIds.includes(track.id)) {
    btnFavCurrent.classList.add('active');
  } else {
    btnFavCurrent.classList.remove('active');
  }
}

btnFavCurrent.addEventListener('click', async () => {
  const track = playbackQueue[currentQueueIndex];
  if (!track) return;
  library = await window.soundVault.toggleTrackInPlaylist({
    playlistId: 'favs',
    trackId: track.id
  });
  renderAll();
});

function togglePlay() {
  if (!audio.src) {
    const visible = getVisibleTracks();
    if (visible.length > 0) startPlaybackFromList(visible, 0);
    return;
  }
  if (audio.paused) {
    audio.play().catch(() => {});
    if (activeJamRoom) broadcastJamTrackState('play');
  } else {
    audio.pause();
    if (activeJamRoom) broadcastJamTrackState('pause');
  }
}

btnPlayPause.addEventListener('click', togglePlay);

audio.addEventListener('play', () => {
  iconPlay.classList.add('hidden');
  iconPause.classList.remove('hidden');
  startVisualizerLoop();
  syncDesktopPresenceAndMediaSession(true);
});

audio.addEventListener('pause', () => {
  iconPlay.classList.remove('hidden');
  iconPause.classList.add('hidden');
  stopVisualizerLoop();
  syncDesktopPresenceAndMediaSession(true);
});

function playNext() {
  if (!playbackQueue.length) return;
  if (isShuffle && playbackQueue.length > 1) {
    let nextIdx = currentQueueIndex;
    while (nextIdx === currentQueueIndex) {
      nextIdx = Math.floor(Math.random() * playbackQueue.length);
    }
    currentQueueIndex = nextIdx;
    playCurrentQueueItem();
    return;
  }

  const atEnd = currentQueueIndex >= playbackQueue.length - 1;
  if (atEnd && recommendationSeed) {
    // Se acabó la cola: seguir con más canciones recomendadas en vez de repetir
    const seedIdx = currentQueueIndex;
    showToast('✨ Buscando más canciones recomendadas...');
    appendMoreRecommendations().then((added) => {
      if (playbackQueue.length - 1 > seedIdx && added) {
        currentQueueIndex = seedIdx + 1;
      } else {
        currentQueueIndex = 0;
      }
      playCurrentQueueItem();
    });
    return;
  }

  currentQueueIndex = (currentQueueIndex + 1) % playbackQueue.length;
  playCurrentQueueItem();
}

function playPrev() {
  if (!playbackQueue.length) return;
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  currentQueueIndex = (currentQueueIndex - 1 + playbackQueue.length) % playbackQueue.length;
  playCurrentQueueItem();
}

btnNext.addEventListener('click', playNext);
btnPrev.addEventListener('click', playPrev);

// Atajos globales recibidos desde el proceso principal (Fn + F6/F7/F8 o Teclas Multimedia de Windows)
if (window.soundVault && typeof window.soundVault.onMediaKey === 'function') {
  window.soundVault.onMediaKey((action) => {
    if (action === 'toggle-play') {
      togglePlay();
      showToast(audio.paused ? '⏸ Pausa' : '▶ Reproduciendo');
    } else if (action === 'next-track') {
      playNext();
      showToast('⏭ Canción siguiente');
    } else if (action === 'prev-track') {
      playPrev();
      showToast('⏮ Canción anterior');
    } else if (action === 'pause') {
      if (!audio.paused) {
        audio.pause();
        if (activeJamRoom) broadcastJamTrackState('pause');
      }
    }
  });
}

// Atajos de teclado en ventana (Fn + F6/F7/F8, F6/F7/F8 directas, Barra espaciadora y Ctrl+Flechas estilo Spotify)
window.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
  const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);

  // Teclas multimedia de hardware
  if (e.code === 'MediaPlayPause' || e.key === 'MediaPlayPause') {
    e.preventDefault();
    togglePlay();
    showToast(audio.paused ? '⏸ Pausa' : '▶ Reproduciendo');
    return;
  }
  if (e.code === 'MediaTrackNext' || e.key === 'MediaTrackNext') {
    e.preventDefault();
    playNext();
    showToast('⏭ Canción siguiente');
    return;
  }
  if (e.code === 'MediaTrackPrevious' || e.key === 'MediaTrackPrevious') {
    e.preventDefault();
    playPrev();
    showToast('⏮ Canción anterior');
    return;
  }

  // Si está escribiendo en un buscador u otro input, no interferir
  if (isInput) return;

  // Fn + F7 / F7: Reproducir o Pausar (estilo Spotify)
  if (e.code === 'F7' || e.key === 'F7') {
    e.preventDefault();
    togglePlay();
    showToast(audio.paused ? '⏸ Pausa' : '▶ Reproduciendo');
    return;
  }

  // Fn + F6 / F6: Canción Anterior (estilo Spotify)
  if (e.code === 'F6' || e.key === 'F6') {
    e.preventDefault();
    playPrev();
    showToast('⏮ Canción anterior');
    return;
  }

  // Fn + F8 / F8: Canción Siguiente (estilo Spotify)
  if (e.code === 'F8' || e.key === 'F8') {
    e.preventDefault();
    playNext();
    showToast('⏭ Canción siguiente');
    return;
  }

  // Tecla L: Mostrar / Ocultar Letra de la canción
  if (e.code === 'KeyL' || e.key === 'l' || e.key === 'L') {
    e.preventDefault();
    toggleLyricsView();
    return;
  }

  // Barra espaciadora: Reproducir / Pausar
  if (e.code === 'Space' || e.key === ' ') {
    e.preventDefault();
    togglePlay();
    return;
  }

  // Ctrl + Flecha Derecha: Siguiente canción
  if (e.ctrlKey && (e.code === 'ArrowRight' || e.key === 'ArrowRight')) {
    e.preventDefault();
    playNext();
    showToast('⏭ Canción siguiente');
    return;
  }

  // Ctrl + Flecha Izquierda: Canción anterior
  if (e.ctrlKey && (e.code === 'ArrowLeft' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    playPrev();
    showToast('⏮ Canción anterior');
    return;
  }
});

let isUserSeeking = false;
let resumeAudioAfterSeek = false;

audio.addEventListener('ended', () => {
  if (isUserSeeking) return;
  if (repeatMode === 'one') {
    audio.currentTime = 0;
    audio.play();
  } else {
    playNext();
  }
});

audio.addEventListener('seeked', () => {
  isUserSeeking = false;
  if (resumeAudioAfterSeek && audio.paused && audio.src) {
    resumeAudioAfterSeek = false;
    audio.play().catch(() => {});
  }
  syncDesktopPresenceAndMediaSession(true);
});

audio.addEventListener('timeupdate', () => {
  if (isUserSeeking || audio.seeking) return;
  if (isFinite(audio.duration) && audio.duration > 0) {
    seekSlider.max = audio.duration;
    seekSlider.value = audio.currentTime;
    const seekPct = (audio.currentTime / audio.duration) * 100;
    seekSlider.style.setProperty('--range-progress', `${seekPct.toFixed(1)}%`);

    const curSec = Math.floor(audio.currentTime);
    const totSec = Math.floor(audio.duration);
    if (curSec !== lastRenderedSecond) {
      lastRenderedSecond = curSec;
      currentTimeText.textContent = formatDuration(curSec);
    }
    if (totSec !== lastRenderedDuration) {
      lastRenderedDuration = totSec;
      totalTimeText.textContent = formatDuration(totSec);
    }
    syncActivePcLyricLine(audio.currentTime);
    syncDesktopPresenceAndMediaSession(false);
  }
});

const startPcSeek = () => {
  isUserSeeking = true;
  resumeAudioAfterSeek = !audio.paused;
};
seekSlider.addEventListener('pointerdown', startPcSeek);
seekSlider.addEventListener('mousedown', startPcSeek);
seekSlider.addEventListener('pointercancel', () => { isUserSeeking = false; });

seekSlider.addEventListener('change', () => {
  isUserSeeking = false;
  if (!isFinite(audio.duration) || audio.duration <= 0) return;
  const maxSafe = audio.duration > 0.3 ? (audio.duration - 0.15) : audio.duration;
  const target = Math.max(0, Math.min(parseFloat(seekSlider.value) || 0, maxSafe));
  try {
    audio.currentTime = target;
  } catch {}
  if (activeJamRoom) broadcastJamTrackState('seek');
});

// Al arrastrar solo actualizamos el tiempo visual; confirmar seek al soltar para no cortar streams remotos
seekSlider.addEventListener('input', () => {
  isUserSeeking = true;
  if (isFinite(audio.duration) && audio.duration > 0) {
    const val = Math.max(0, Math.min(parseFloat(seekSlider.value) || 0, audio.duration));
    const seekPct = (val / audio.duration) * 100;
    seekSlider.style.setProperty('--range-progress', `${seekPct.toFixed(1)}%`);
    currentTimeText.textContent = formatDuration(Math.floor(val));
  }
});

const btnVolumeMute = document.getElementById('btnVolumeMute');
const iconVolHigh = document.getElementById('iconVolHigh');
const iconVolLow = document.getElementById('iconVolLow');
const iconVolMute = document.getElementById('iconVolMute');
const volumePctText = document.getElementById('volumePctText');
let lastNonZeroVolume = parseFloat(localStorage.getItem('sspotify_saved_volume') || '0.9');

function updateVolumeUI(val) {
  const pct = Math.round(val * 100);
  volumeSlider.value = val;
  volumeSlider.style.setProperty('--range-progress', `${pct}%`);
  volumeSlider.title = `Volumen: ${pct}%`;
  if (volumePctText) volumePctText.textContent = `${pct}%`;

  if (iconVolHigh && iconVolLow && iconVolMute) {
    if (val <= 0.001) {
      iconVolHigh.classList.add('hidden');
      iconVolLow.classList.add('hidden');
      iconVolMute.classList.remove('hidden');
    } else if (val < 0.5) {
      iconVolHigh.classList.add('hidden');
      iconVolLow.classList.remove('hidden');
      iconVolMute.classList.add('hidden');
    } else {
      iconVolHigh.classList.remove('hidden');
      iconVolLow.classList.add('hidden');
      iconVolMute.classList.add('hidden');
    }
  }
}

// Inicializar barra de volumen al arrancar
const initialVolume = parseFloat(localStorage.getItem('sspotify_saved_volume') || volumeSlider.value || '0.9');
setMasterVolume(initialVolume);
updateVolumeUI(initialVolume);

volumeSlider.addEventListener('input', () => {
  const val = parseFloat(volumeSlider.value);
  setMasterVolume(val);
  if (val > 0) lastNonZeroVolume = val;
  localStorage.setItem('sspotify_saved_volume', String(lastNonZeroVolume));
  updateVolumeUI(val);
});

if (btnVolumeMute) {
  btnVolumeMute.addEventListener('click', () => {
    if (currentMasterVolume > 0.001) {
      lastNonZeroVolume = currentMasterVolume;
      localStorage.setItem('sspotify_saved_volume', String(lastNonZeroVolume));
      setMasterVolume(0);
      updateVolumeUI(0);
      showToast('🔇 Silenciado');
    } else {
      const restored = lastNonZeroVolume > 0.05 ? lastNonZeroVolume : 0.9;
      setMasterVolume(restored);
      updateVolumeUI(restored);
      showToast(`🔊 Volumen: ${Math.round(restored * 100)}%`);
    }
  });
}

const volumeBox = document.querySelector('.sp-volume-box');
if (volumeBox) {
  volumeBox.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.05 : -0.05;
    let newVol = Math.max(0, Math.min(1, parseFloat(volumeSlider.value) + step));
    newVol = Math.round(newVol * 100) / 100;
    setMasterVolume(newVol);
    if (newVol > 0) lastNonZeroVolume = newVol;
    localStorage.setItem('sspotify_saved_volume', String(lastNonZeroVolume));
    updateVolumeUI(newVol);
  }, { passive: false });
}

const btnSmartVolume = document.getElementById('btnSmartVolume');
if (btnSmartVolume) {
  btnSmartVolume.classList.toggle('active', isSmartVolumeEnabled);
  btnSmartVolume.addEventListener('click', () => {
    isSmartVolumeEnabled = !isSmartVolumeEnabled;
    localStorage.setItem('sspotify_smart_volume', isSmartVolumeEnabled ? 'true' : 'false');
    btnSmartVolume.classList.toggle('active', isSmartVolumeEnabled);
    if (!audioCtx) {
      initVisualizer();
    } else {
      applySmartVolumeSettings();
    }
    if (isSmartVolumeEnabled) {
      showToast('🔊 Smart Volume activado: Nivelación uniforme entre canciones');
    } else {
      showToast('🔈 Smart Volume desactivado: Volumen original');
    }
  });
}

// ==================== MOTOR DE LETRAS SINCRONIZADAS (LRC + TEXTO) ====================
const PC_LYRICS_CACHE_KEY = 'sspotify_lyrics_cache_v1';
let pcLyricsCache = {};
try {
  pcLyricsCache = JSON.parse(localStorage.getItem(PC_LYRICS_CACHE_KEY) || '{}') || {};
} catch {
  pcLyricsCache = {};
}

let activePcLyricsTrackKey = '';
let activePcLyricsLines = [];
let activePcLyricsIsSynced = false;
let activePcLyricIdx = -1;
let pcLyricsFetchToken = 0;
let pcManualLyricsScrollUntil = 0;

function getPcLyricsCacheKey(track) {
  return `${(track?.artist || '').trim().toLowerCase()}::${(track?.title || '').trim().toLowerCase()}`;
}

function savePcLyricsToCache(key, data) {
  if (!key || !data) return;
  try {
    pcLyricsCache[key] = data;
    const keys = Object.keys(pcLyricsCache);
    if (keys.length > 200) {
      keys.slice(0, keys.length - 200).forEach((k) => delete pcLyricsCache[k]);
    }
    localStorage.setItem(PC_LYRICS_CACHE_KEY, JSON.stringify(pcLyricsCache));
  } catch {}
}

function parseLrcText(rawLrc) {
  if (!rawLrc) return [];
  const rows = [];
  const timeTagRe = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const rawLine of String(rawLrc).split(/\r?\n/)) {
    const tags = [...rawLine.matchAll(timeTagRe)];
    if (!tags.length) continue;
    const text = rawLine.replace(timeTagRe, '').trim();
    for (const m of tags) {
      const mins = parseInt(m[1], 10);
      const secs = parseInt(m[2], 10);
      const msRaw = (m[3] || '0').padEnd(3, '0').slice(0, 3);
      const timeSec = mins * 60 + secs + parseInt(msRaw, 10) / 1000;
      rows.push({ timeSec, text: text || '♪' });
    }
  }
  rows.sort((a, b) => a.timeSec - b.timeSec);
  return rows;
}

function resetPcLyricsViewForTrack(track) {
  const coverBox = document.getElementById('lyricsCoverBox');
  const titleEl = document.getElementById('lyricsTrackTitle');
  const artistEl = document.getElementById('lyricsTrackArtist');
  const badgeEl = document.getElementById('lyricsSyncBadge');
  if (!track) return;
  const coverSrc = track.coverPath ? toFileUrl(track.coverPath) : track.thumbnailUrl || '';
  if (coverBox) {
    coverBox.innerHTML = coverSrc ? `<img src="${coverSrc}" alt="" />` : '<span>♫</span>';
  }
  if (titleEl) titleEl.textContent = track.title || 'Sin título';
  if (artistEl) artistEl.textContent = track.artist || '';
  if (badgeEl) badgeEl.textContent = 'LETRA DE LA CANCIÓN';
  activePcLyricsTrackKey = '';
  activePcLyricsLines = [];
  activePcLyricsIsSynced = false;
  activePcLyricIdx = -1;
}

function renderPcLyricsEmpty(msg) {
  const container = document.getElementById('lyricsLinesContainer');
  if (!container) return;
  container.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'sp-lyrics-empty';
  box.textContent = msg;
  container.appendChild(box);
}

function renderPcLyricsLines(data) {
  const container = document.getElementById('lyricsLinesContainer');
  const badgeEl = document.getElementById('lyricsSyncBadge');
  if (!container) return;
  container.innerHTML = '';

  const parsed = parseLrcText(data?.syncedLyrics);
  if (parsed.length) {
    activePcLyricsLines = parsed;
    activePcLyricsIsSynced = true;
    activePcLyricIdx = -1;
    if (badgeEl) badgeEl.textContent = `LETRA SINCRONIZADA • ${data.source || 'LRCLIB'} (clic en una línea para saltar)`;

    parsed.forEach((line, idx) => {
      const p = document.createElement('p');
      p.className = 'sp-lyrics-line synced';
      p.dataset.idx = String(idx);
      p.textContent = line.text;
      p.addEventListener('click', () => {
        if (isFinite(audio.duration) && audio.duration > 0) {
          audio.currentTime = Math.max(0, Math.min(line.timeSec, audio.duration - 0.1));
          if (audio.paused) audio.play().catch(() => {});
          if (activeJamRoom) broadcastJamTrackState('seek');
          pcManualLyricsScrollUntil = 0;
          syncActivePcLyricLine(line.timeSec, true);
        }
      });
      container.appendChild(p);
    });
    syncActivePcLyricLine(audio.currentTime || 0, true);
    return;
  }

  activePcLyricsLines = [];
  activePcLyricsIsSynced = false;
  activePcLyricIdx = -1;
  const plainLines = String(data?.plainLyrics || '').split(/\r?\n/);
  if (badgeEl) badgeEl.textContent = `LETRA COMPLETA • ${data?.source || 'TEXTO'}`;
  plainLines.forEach((rawLine) => {
    const p = document.createElement('p');
    p.className = 'sp-lyrics-line plain';
    p.textContent = rawLine.trim() || ' ';
    container.appendChild(p);
  });
}

function syncActivePcLyricLine(curSec, forceScroll = false) {
  if (!activePcLyricsIsSynced || !activePcLyricsLines.length) return;
  const container = document.getElementById('lyricsLinesContainer');
  if (!container || !document.getElementById('viewLyrics')?.classList.contains('active')) return;

  let nextIdx = -1;
  for (let i = 0; i < activePcLyricsLines.length; i++) {
    if (curSec + 0.15 >= activePcLyricsLines[i].timeSec) nextIdx = i;
    else break;
  }
  if (nextIdx === activePcLyricIdx && !forceScroll) return;

  activePcLyricIdx = nextIdx;
  const nodes = container.querySelectorAll('.sp-lyrics-line.synced');
  nodes.forEach((node, idx) => {
    node.classList.toggle('active', idx === nextIdx);
    node.classList.toggle('past', nextIdx >= 0 && idx < nextIdx);
  });

  if (nextIdx >= 0 && nodes[nextIdx] && (forceScroll || Date.now() > pcManualLyricsScrollUntil)) {
    nodes[nextIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

async function loadLyricsForPcTrack(track, forceReload = false) {
  if (!track) {
    renderPcLyricsEmpty('Reproduce una canción para ver su letra.');
    return;
  }
  const cacheKey = getPcLyricsCacheKey(track);
  if (!forceReload && activePcLyricsTrackKey === cacheKey && (activePcLyricsLines.length || document.querySelector('#lyricsLinesContainer .sp-lyrics-line'))) {
    syncActivePcLyricLine(audio.currentTime || 0, true);
    return;
  }

  resetPcLyricsViewForTrack(track);
  activePcLyricsTrackKey = cacheKey;
  const token = ++pcLyricsFetchToken;

  if (!forceReload && pcLyricsCache[cacheKey]) {
    renderPcLyricsLines(pcLyricsCache[cacheKey]);
    return;
  }

  renderPcLyricsEmpty('Buscando letra de la canción...');
  try {
    const res = await window.soundVault.fetchLyrics({
      title: track.title,
      artist: track.artist,
      duration: isFinite(audio.duration) ? audio.duration : 0
    });
    if (token !== pcLyricsFetchToken) return;
    if (res?.ok && (res.syncedLyrics || res.plainLyrics)) {
      savePcLyricsToCache(cacheKey, res);
      renderPcLyricsLines(res);
    } else {
      renderPcLyricsEmpty(res?.error || 'No se encontró la letra de esta canción.');
    }
  } catch {
    if (token === pcLyricsFetchToken) {
      renderPcLyricsEmpty('No se pudo conectar para buscar la letra.');
    }
  }
}

function toggleLyricsView() {
  const isLyricsOpen = document.getElementById('viewLyrics')?.classList.contains('active');
  if (isLyricsOpen) {
    switchView(lastNonLyricsView || 'library');
  } else {
    switchView('lyrics');
  }
}

document.getElementById('btnLyricsToggle')?.addEventListener('click', toggleLyricsView);
document.getElementById('btnCloseLyricsView')?.addEventListener('click', () => {
  switchView(lastNonLyricsView || 'library');
});
document.getElementById('btnRetryLyrics')?.addEventListener('click', () => {
  const currentTrack = playbackQueue[currentQueueIndex];
  if (currentTrack) loadLyricsForPcTrack(currentTrack, true);
});
document.getElementById('lyricsLinesContainer')?.addEventListener('wheel', () => {
  pcManualLyricsScrollUntil = Date.now() + 4500;
}, { passive: true });

// Cola de reproducción, botón Mini-Foco y Pantalla Completa
const queuePopover = document.getElementById('queuePopover');
const btnQueueToggle = document.getElementById('btnQueueToggle');
const queuePopoverList = document.getElementById('queuePopoverList');

function renderQueuePopover() {
  if (!queuePopoverList) return;
  queuePopoverList.innerHTML = '';
  if (!playbackQueue.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:18px; text-align:center; font-size:12px; color:#b3b3b3;';
    empty.textContent = 'No hay canciones en la cola.';
    queuePopoverList.appendChild(empty);
    return;
  }
  const start = Math.max(0, currentQueueIndex);
  const slice = playbackQueue.slice(start, start + 30);
  slice.forEach((trk, offset) => {
    const absIdx = start + offset;
    const row = document.createElement('div');
    row.className = 'sp-queue-item' + (absIdx === currentQueueIndex ? ' current' : '');
    const meta = document.createElement('div');
    meta.className = 'sp-queue-item-meta';
    const t = document.createElement('div');
    t.className = 'sp-queue-item-title';
    t.textContent = trk.title || 'Sin título';
    const a = document.createElement('div');
    a.className = 'sp-queue-item-artist';
    a.textContent = trk.artist || '';
    meta.appendChild(t);
    meta.appendChild(a);
    row.appendChild(meta);
    row.addEventListener('click', () => {
      currentQueueIndex = absIdx;
      playCurrentQueueItem();
      renderQueuePopover();
    });
    queuePopoverList.appendChild(row);
  });
}

btnQueueToggle?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!queuePopover) return;
  const open = queuePopover.classList.toggle('hidden') === false;
  btnQueueToggle.classList.toggle('active', open);
  if (open) renderQueuePopover();
});

document.addEventListener('click', (e) => {
  if (queuePopover && !queuePopover.classList.contains('hidden') && !queuePopover.contains(e.target) && e.target !== btnQueueToggle) {
    queuePopover.classList.add('hidden');
    btnQueueToggle?.classList.remove('active');
  }
});

document.getElementById('btnMiniFocusToggle')?.addEventListener('click', toggleLyricsView);

const btnFullscreenToggle = document.getElementById('btnFullscreenToggle');
btnFullscreenToggle?.addEventListener('click', async () => {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      btnFullscreenToggle.classList.add('active');
    } else {
      await document.exitFullscreen();
      btnFullscreenToggle.classList.remove('active');
    }
  } catch {}
});

playbackSpeedSelect.addEventListener('change', () => {
  audio.playbackRate = parseFloat(playbackSpeedSelect.value);
});

btnShuffleToggle.addEventListener('click', () => {
  isShuffle = !isShuffle;
  btnShuffleToggle.classList.toggle('active', isShuffle);
  showToast(isShuffle ? 'Aleatorio activado' : 'Aleatorio desactivado');
});

btnRepeatToggle.addEventListener('click', () => {
  repeatMode = repeatMode === 'all' ? 'one' : 'all';
  btnRepeatToggle.classList.toggle('active', repeatMode === 'one');
  showToast(repeatMode === 'one' ? 'Repetir canción actual' : 'Repetir toda la lista');
});

document.getElementById('btnPlayAll').addEventListener('click', () => {
  const visible = getVisibleTracks();
  if (visible.length) startPlaybackFromList(visible, 0);
});

document.getElementById('btnShuffleAll').addEventListener('click', () => {
  const visible = getVisibleTracks();
  if (!visible.length) return;
  isShuffle = true;
  btnShuffleToggle.classList.add('active');
  const randomIdx = Math.floor(Math.random() * visible.length);
  startPlaybackFromList(visible, randomIdx);
});

let filterDebounceTimer = null;
librarySearchInput.addEventListener('input', (e) => {
  searchQueryFilter = e.target.value;
  clearTimeout(filterDebounceTimer);
  filterDebounceTimer = setTimeout(() => {
    renderTracksTable();
  }, 70);
});

// ==================== SSPOTIFY JAM EN VIVO ====================
const modalJam = document.getElementById('modalJam');
const btnOpenJamModal = document.getElementById('btnOpenJamModal');
const jamLiveBanner = document.getElementById('jamLiveBanner');
const jamBannerRoomCode = document.getElementById('jamBannerRoomCode');
const jamPeersText = document.getElementById('jamPeersText');

btnOpenJamModal?.addEventListener('click', () => {
  modalJam.classList.remove('hidden');
});

document.getElementById('btnCloseJamModal')?.addEventListener('click', () => {
  modalJam.classList.add('hidden');
});

document.getElementById('btnStartNewJam')?.addEventListener('click', () => {
  const code = 'JAM-' + Math.floor(1000 + Math.random() * 9000);
  connectToJamRoom(code);
  modalJam.classList.add('hidden');
});

document.getElementById('btnJoinExistingJam')?.addEventListener('click', () => {
  const raw = document.getElementById('joinJamCodeInput')?.value.trim().toUpperCase();
  if (!raw) {
    showToast('Ingresa el código de la sala Jam');
    return;
  }
  connectToJamRoom(raw);
  modalJam.classList.add('hidden');
});

document.getElementById('btnCopyJamCode')?.addEventListener('click', async () => {
  if (!activeJamRoom) return;
  try {
    await navigator.clipboard.writeText(activeJamRoom);
    showToast(`Código ${activeJamRoom} copiado al portapapeles`);
  } catch {}
});

document.getElementById('btnSyncJamNow')?.addEventListener('click', () => {
  broadcastJamTrackState('track-change');
  showToast('Estado de reproducción enviado a la Jam');
});

document.getElementById('btnLeaveJam')?.addEventListener('click', () => {
  disconnectJamRoom();
  showToast('Saliste de la Jam');
});

function connectToJamRoom(roomCode) {
  disconnectJamRoom();
  activeJamRoom = roomCode.trim().toUpperCase();
  jamPeers.clear();
  const myName = library.profile?.username || 'Usuario';
  jamPeers.add(myName);

  btnOpenJamModal.classList.add('live');
  document.getElementById('jamBtnLabel').textContent = activeJamRoom;
  jamLiveBanner.classList.remove('hidden');
  jamBannerRoomCode.textContent = activeJamRoom;
  updateJamPeersLabel();

  const topic = `sspotify_jam_${activeJamRoom.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase()}`;
  jamEventSource = new EventSource(`https://ntfy.sh/${topic}/sse`);

  jamEventSource.onmessage = (evt) => {
    try {
      const wrapper = JSON.parse(evt.data);
      if (!wrapper.message) return;
      const msg = JSON.parse(wrapper.message);
      handleIncomingJamMessage(msg);
    } catch {}
  };

  // Anunciar ingreso a la sala
  window.soundVault.publishJamEvent({
    roomCode: activeJamRoom,
    message: {
      type: 'join',
      senderId: library.profile?.id || 'me',
      senderName: myName
    }
  });

  showToast(`Conectado a la sala ${activeJamRoom}`);
}

function disconnectJamRoom() {
  if (jamEventSource) {
    jamEventSource.close();
    jamEventSource = null;
  }
  activeJamRoom = '';
  btnOpenJamModal.classList.remove('live');
  document.getElementById('jamBtnLabel').textContent = 'Jam';
  jamLiveBanner.classList.add('hidden');
}

function updateJamPeersLabel() {
  const names = Array.from(jamPeers);
  jamPeersText.textContent = `Conectados (${names.length}): ${names.join(', ')}`;
}

function broadcastJamTrackState(action) {
  if (!activeJamRoom || jamIgnoreNextRemoteEvent) return;
  const track = playbackQueue[currentQueueIndex];
  if (!track) return;

  window.soundVault.publishJamEvent({
    roomCode: activeJamRoom,
    message: {
      type: 'sync',
      action,
      senderId: library.profile?.id || 'me',
      senderName: library.profile?.username || 'Amigo',
      track: {
        title: track.title,
        artist: track.artist,
        duration: track.duration || 0,
        searchQuery: `${track.artist} - ${track.title} audio`
      },
      currentTime: Math.floor(audio.currentTime || 0),
      paused: audio.paused
    }
  });
}

function handleIncomingJamMessage(msg) {
  const myId = library.profile?.id || 'me';
  if (!msg || msg.senderId === myId) return;

  if (msg.senderName) {
    jamPeers.add(msg.senderName);
    updateJamPeersLabel();
  }

  if (msg.type === 'join') {
    showToast(`🎧 ${msg.senderName} se unió a la Jam`);
    return;
  }

  if (msg.type === 'sync' && msg.track) {
    jamIgnoreNextRemoteEvent = true;
    setTimeout(() => {
      jamIgnoreNextRemoteEvent = false;
    }, 600);

    const existing = findMatchingLocalTrack(msg.track);
    if (existing) {
      const currentPlaying = playbackQueue[currentQueueIndex];
      if (!currentPlaying || currentPlaying.id !== existing.id) {
        jamPendingSeekSec = msg.currentTime || 0;
        startPlaybackFromList(
          [existing, ...library.tracks.filter((t) => t.id !== existing.id)],
          0,
          true
        );
        showToast(`🎧 ${msg.senderName} puso "${existing.title}"`);
      } else {
        if (Math.abs((audio.currentTime || 0) - (msg.currentTime || 0)) > 3) {
          audio.currentTime = msg.currentTime || 0;
        }
        if (msg.paused && !audio.paused) audio.pause();
        if (!msg.paused && audio.paused) audio.play();
      }
    } else if (!isDownloading) {
      showToast(`🎧 ${msg.senderName} puso "${msg.track.title}" — Descargando para sincronizar...`);
      autoPlayAfterNextDownload = true;
      autoPlayItem = msg.track;
      jamPendingSeekSec = msg.currentTime || 0;
      triggerBatchDownload([msg.track]);
    }
  }
}

// ==================== GITHUB AUTO-UPDATER (100% AUTOMÁTICO CON REINICIO) ====================
const updateAvailableBanner = document.getElementById('updateAvailableBanner');
const updateBannerText = document.getElementById('updateBannerText');
const appVersionBadge = document.getElementById('appVersionBadge');

async function loadUpdaterMetadata(silentCheck = false, restartIfUpdated = false) {
  const info = await window.soundVault.getUpdaterInfo();
  if (appVersionBadge) appVersionBadge.textContent = `v${info.version}`;

  const res = await window.soundVault.checkForUpdates();
  if (res.ok && res.hasUpdate) {
    updateBannerText.textContent = `¡Nueva actualización v${res.remoteVersion} descargada y lista!`;
    updateAvailableBanner.classList.remove('hidden');
    if (restartIfUpdated) {
      showToast(`¡Actualización v${res.remoteVersion} descargada! Reiniciando SSpotify...`);
      setTimeout(() => {
        window.soundVault.restartApp();
      }, 900);
    } else if (!silentCheck) {
      showToast(`Actualización v${res.remoteVersion} lista para aplicar`);
    }
  } else if (!silentCheck) {
    showToast(`SSpotify ya está en la última versión (v${info.version})`);
  }
}

document.getElementById('btnOpenUpdaterModal')?.addEventListener('click', () => {
  showToast('Buscando y descargando actualizaciones...');
  loadUpdaterMetadata(false, true);
});

document.getElementById('btnInstallUpdateNow')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnInstallUpdateNow');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Descargando y reiniciando...';
  }
  showToast('Descargando actualización y reiniciando SSpotify...');
  await window.soundVault.applyUpdate();
  setTimeout(() => {
    window.soundVault.restartApp();
  }, 600);
});

// Comprobar actualizaciones automáticamente cada 2 minutos en segundo plano
setInterval(() => {
  loadUpdaterMetadata(true);
}, 120000);

// ==================== BUSCADOR Y DESCARGADOR ESTILO SPOTIFY ====================
downloadInput.addEventListener('input', () => {
  const val = downloadInput.value.trim();
  btnClearOmniSearch.classList.toggle('hidden', !val);
});

btnClearOmniSearch.addEventListener('click', () => {
  downloadInput.value = '';
  btnClearOmniSearch.classList.add('hidden');
  analyzedResultsSection.classList.add('hidden');
  searchExploreDefault.classList.remove('hidden');
  downloadInput.focus();
});

async function handleAnalyze() {
  const query = downloadInput.value.trim();
  if (!query) {
    switchView('downloader');
    downloadInput.focus();
    return;
  }

  switchView('downloader');
  btnAnalyzeSource.disabled = true;
  btnAnalyzeSource.innerHTML = '<span>Buscando...</span>';

  const res = await window.soundVault.analyzeSource(query);
  btnAnalyzeSource.disabled = false;
  btnAnalyzeSource.innerHTML = '<span>Buscar</span>';

  if (!res.ok) {
    showToast(`Error: ${res.error}`);
    return;
  }

  const { collectionTitle, items, sourceType, targetPlaylistCleanName } = res.data;
  const uniqueSelectedSoFar = [];
  analyzedItems = items.map((item) => {
    const alreadySaved = Boolean(findMatchingLocalTrack(item));
    const isDupInList = uniqueSelectedSoFar.some((prev) => isSameCanonicalTrack(prev, item));
    if (!isDupInList) uniqueSelectedSoFar.push(item);
    const shouldSelect = sourceType === 'search' ? !alreadySaved && !isDupInList : !isDupInList;
    return { ...item, selected: shouldSelect };
  });

  searchExploreDefault.classList.add('hidden');
  analyzedResultsSection.classList.remove('hidden');
  analyzedCollectionTitle.textContent = collectionTitle;
  analyzedCountText.textContent = `${analyzedItems.length} canciones encontradas`;

  if (
    sourceType.includes('playlist') ||
    sourceType.includes('album') ||
    sourceType === 'shared-playlist'
  ) {
    chkCreatePlaylist.checked = true;
    targetPlaylistNameInput.value = targetPlaylistCleanName || collectionTitle;
  } else {
    chkCreatePlaylist.checked = false;
    targetPlaylistNameInput.value = '';
  }

  renderAnalyzedItems();
}

function handlePlayOrDownloadSearchResult(item) {
  const existing = findMatchingLocalTrack(item);
  if (existing) {
    startPlaybackWithRecommendations(existing, item);
    showToast(`Reproduciendo "${existing.title}"`);
  } else {
    autoPlayAfterNextDownload = true;
    autoPlayItem = { ...item, withRecommendations: true };
    showToast(`Descargando "${item.title}" para reproducir...`);
    triggerBatchDownload([item]);
  }
}

function renderAnalyzedItems() {
  topResultCard.innerHTML = '';
  analyzedItemsList.innerHTML = '';

  if (!analyzedItems.length) return;

  const top = analyzedItems[0];
  const topLocal = findMatchingLocalTrack(top);
  topResultCard.innerHTML = `
    ${
      top.thumbnail
        ? `<img class="sp-top-thumb" src="${top.thumbnail}" loading="lazy" decoding="async" alt="" />`
        : `<div class="sp-top-thumb"></div>`
    }
    <div class="sp-top-title" title="${top.title}">${top.title}</div>
    <div class="sp-top-sub">
      <span>${top.artist}</span>
      ${top.duration ? `<span>• ${formatDuration(top.duration)}</span>` : ''}
      <span class="sp-top-pill">${topLocal ? 'En tu biblioteca' : 'Canción'}</span>
    </div>
    <button class="sp-top-play-fab" title="${topLocal ? 'Reproducir ahora' : 'Descargar y reproducir'}">
      <svg viewBox="0 0 24 24" fill="currentColor">
        <polygon points="6 4 20 12 6 20 6 4"></polygon>
      </svg>
    </button>
  `;

  topResultCard.onclick = () => {
    handlePlayOrDownloadSearchResult(top);
  };
  topResultCard.oncontextmenu = (e) => {
    e.preventDefault();
    const currentMatch = findMatchingLocalTrack(top);
    openContextMenu(e.clientX, e.clientY, {
      title: top.title,
      artist: top.artist,
      trackId: currentMatch ? currentMatch.id : null,
      localTrack: currentMatch,
      searchItem: top
    });
  };

  const frag = document.createDocumentFragment();
  analyzedItems.forEach((item, idx) => {
    const localMatch = findMatchingLocalTrack(item);
    const div = document.createElement('div');
    div.className = 'analyzed-item';
    div.innerHTML = `
      <div class="analyzed-item-left">
        <input type="checkbox" class="item-chk" ${item.selected ? 'checked' : ''} />
        <div class="analyzed-thumb-wrap" title="${localMatch ? 'Reproducir' : 'Descargar y reproducir'}">
          ${item.thumbnail ? `<img src="${item.thumbnail}" loading="lazy" decoding="async" alt="" />` : ''}
          <div class="analyzed-thumb-play">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <polygon points="6 4 20 12 6 20 6 4"></polygon>
            </svg>
          </div>
        </div>
        <div class="analyzed-item-meta">
          <h4 title="${item.title}">${item.title}</h4>
          <p>${item.artist}</p>
        </div>
      </div>
      <div class="analyzed-item-right">
        ${item.duration ? `<span class="analyzed-duration">${formatDuration(item.duration)}</span>` : ''}
        ${localMatch ? `<button class="quick-single-del-btn" title="Eliminar canción del equipo">🗑️</button>` : ''}
        <button class="quick-single-dl-btn ${localMatch ? 'saved' : ''}">
          ${localMatch ? '▶ Guardada' : (library.settings?.storageMode === 'both' ? '🔄 Ambos' : (library.settings?.storageMode === 'drive' ? '☁️ Drive' : '↓ MP3'))}
        </button>
      </div>
    `;

    div.querySelector('.item-chk').addEventListener('change', (e) => {
      analyzedItems[idx].selected = e.target.checked;
    });

    div.querySelector('.analyzed-thumb-wrap').addEventListener('click', () => {
      handlePlayOrDownloadSearchResult(item);
    });

    const quickDelBtn = div.querySelector('.quick-single-del-btn');
    if (quickDelBtn && localMatch) {
      quickDelBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await deleteLocalTrackFlow(localMatch);
      });
    }

    div.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const currentMatch = findMatchingLocalTrack(item);
      openContextMenu(e.clientX, e.clientY, {
        title: item.title,
        artist: item.artist,
        trackId: currentMatch ? currentMatch.id : null,
        localTrack: currentMatch,
        searchItem: item
      });
    });

    div.querySelector('.quick-single-dl-btn').addEventListener('click', () => {
      const currentMatch = findMatchingLocalTrack(item);
      if (currentMatch) {
        handlePlayOrDownloadSearchResult(item);
      } else {
        triggerBatchDownload([item]);
      }
    });

    frag.appendChild(div);
  });

  analyzedItemsList.appendChild(frag);
}

btnAnalyzeSource.addEventListener('click', handleAnalyze);
downloadInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') handleAnalyze();
});

btnToggleSelectAll.addEventListener('click', () => {
  const allSelected = analyzedItems.every((i) => i.selected);
  analyzedItems.forEach((i) => (i.selected = !allSelected));
  renderAnalyzedItems();
});

btnDownloadSelected.addEventListener('click', () => {
  const selected = analyzedItems.filter((i) => i.selected);
  if (!selected.length) {
    showToast('Selecciona al menos una canción para descargar');
    return;
  }
  triggerBatchDownload(selected);
});

async function triggerBatchDownload(itemsToDownload, explicitStorageMode = '') {
  if (isDownloading) {
    showToast('Ya hay una descarga en progreso');
    return;
  }

  const playlistName =
    chkCreatePlaylist.checked && targetPlaylistNameInput.value.trim()
      ? targetPlaylistNameInput.value.trim()
      : '';

  const dedupedItems = [];
  for (const cand of itemsToDownload || []) {
    if (!dedupedItems.some((prev) => isSameCanonicalTrack(prev, cand))) {
      dedupedItems.push(cand);
    }
  }

  if (!playlistName && !explicitStorageMode && dedupedItems.length > 0) {
    const allMatched = dedupedItems.map((it) => findMatchingLocalTrack(it)).filter(Boolean);
    if (allMatched.length === dedupedItems.length) {
      startPlaybackWithRecommendations(allMatched[0], dedupedItems[0]);
      showToast(`▶️ Reproduciendo "${allMatched[0].title}" (ya descargada)`);
      return;
    }
  }

  isDownloading = true;
  downloadProgressBox.classList.remove('hidden');

  const storageMode =
    explicitStorageMode ||
    document.getElementById('dlStorageModeSelect')?.value ||
    library.settings?.storageMode ||
    'local';

  const res = await window.soundVault.startDownload({
    items: dedupedItems,
    playlistName,
    storageMode
  });

  isDownloading = false;
  if (res.library) {
    library = res.library;
    renderAll();
    if (autoPlayAfterNextDownload && library.tracks.length > 0) {
      autoPlayAfterNextDownload = false;
      const wanted = autoPlayItem;
      autoPlayItem = null;
      const downloaded =
        (wanted && findMatchingLocalTrack(wanted)) || library.tracks[library.tracks.length - 1];
      if (wanted && wanted.withRecommendations) {
        startPlaybackWithRecommendations(downloaded, wanted);
      } else {
        startPlaybackFromList(
          [downloaded, ...library.tracks.filter((t) => t.id !== downloaded.id)],
          0,
          true
        );
      }
    }
  }
  autoPlayAfterNextDownload = false;
  autoPlayItem = null;
  if (res.errors && res.errors.length > 0) {
    if (res.downloadedCount === 0) {
      showToast(`⚠️ No se pudo descargar: ${res.errors[0].error || 'Error al procesar el audio'}`);
    } else {
      showToast(`⚠️ ${res.downloadedCount} descargada(s), pero ${res.errors.length} fallaron`);
    }
  } else if (res.downloadedCount === 0) {
    showToast('⚠️ No se procesaron canciones');
  } else if (storageMode === 'both') {
    showToast(`🔄 ${res.downloadedCount} canción(es) guardadas en tu PC (Offline) y respaldadas en Google Drive`);
  } else if (storageMode === 'drive') {
    showToast(`☁️ ${res.downloadedCount} canción(es) guardadas en Google Drive / Nube (Recuerda que requieren internet)`);
  } else {
    showToast(`💾 Descarga lista (${res.downloadedCount} MP3 en tu biblioteca)`);
  }
}

window.soundVault.onDownloadProgress((evt) => {
  if (evt.type === 'item-start' || evt.type === 'item-progress') {
    downloadProgressBox.classList.remove('hidden');
    dlStepBadge.textContent = `DESCARGANDO ${evt.index}/${evt.total}`;
    dlCurrentTitle.textContent = `${evt.artist ? evt.artist + ' - ' : ''}${evt.title} ${
      evt.stage ? '(' + evt.stage + ')' : ''
    }`;
    dlPercentText.textContent = `${evt.percent || 0}%`;
    dlProgressBar.style.width = `${evt.percent || 0}%`;
  } else if (evt.type === 'item-complete') {
    window.soundVault.getLibrary().then((lib) => {
      library = lib;
      renderAll();
    });
  } else if (evt.type === 'item-error') {
    showToast(`⚠️ Error en "${evt.title}": ${evt.error || 'No se pudo convertir a MP3'}`);
  } else if (evt.type === 'queue-finished') {
    setTimeout(() => {
      downloadProgressBox.classList.add('hidden');
    }, 2200);
  }
});

btnCancelDownload.addEventListener('click', async () => {
  await window.soundVault.cancelDownload();
  downloadProgressBox.classList.add('hidden');
  isDownloading = false;
  autoPlayAfterNextDownload = false;
  showToast('Descarga cancelada');
});

// ==================== GESTIÓN DE PLAYLISTS (CON FOTO) Y CARPETAS ====================
const modalNewPlaylist = document.getElementById('modalNewPlaylist');
const newPlaylistName = document.getElementById('newPlaylistName');
const newPlaylistDesc = document.getElementById('newPlaylistDesc');
const newPlCoverPreview = document.getElementById('newPlCoverPreview');
const newPlCoverPlaceholder = document.getElementById('newPlCoverPlaceholder');

document.getElementById('btnNewPlaylist').addEventListener('click', () => {
  newPlaylistName.value = '';
  newPlaylistDesc.value = '';
  pendingNewPlaylistCover = '';
  newPlCoverPreview.classList.add('hidden');
  newPlCoverPlaceholder.classList.remove('hidden');
  modalNewPlaylist.classList.remove('hidden');
  newPlaylistName.focus();
});

document.getElementById('btnPickNewPlCover')?.addEventListener('click', async () => {
  const res = await window.soundVault.pickImageFile('plcover');
  if (res.ok && res.filePath) {
    pendingNewPlaylistCover = res.filePath;
    newPlCoverPreview.src = toFileUrl(res.filePath);
    newPlCoverPreview.classList.remove('hidden');
    newPlCoverPlaceholder.classList.add('hidden');
  }
});

document.getElementById('btnCancelPlaylistModal').addEventListener('click', () => {
  modalNewPlaylist.classList.add('hidden');
});

document.getElementById('btnConfirmCreatePlaylist').addEventListener('click', async () => {
  const name = newPlaylistName.value.trim();
  if (!name) return;
  library = await window.soundVault.createPlaylist({
    name,
    description: newPlaylistDesc.value.trim(),
    coverPath: pendingNewPlaylistCover
  });
  modalNewPlaylist.classList.add('hidden');
  renderAll();
  showToast(`Playlist "${name}" creada`);
});

btnDeleteCurrentPlaylist.addEventListener('click', async () => {
  if (!currentFilterPlaylistId) return;
  if (!confirm('¿Eliminar esta playlist? (Los archivos MP3 no se borrarán)')) return;
  library = await window.soundVault.deletePlaylist(currentFilterPlaylistId);
  currentFilterPlaylistId = null;
  renderAll();
});

document.getElementById('btnOpenFolder').addEventListener('click', () => {
  window.soundVault.openDownloadsFolder();
});

document.getElementById('btnImportLocal').addEventListener('click', async () => {
  library = await window.soundVault.importLocalMp3s();
  renderAll();
  showToast('Archivos MP3 locales importados');
});

// ==================== GOOGLE DRIVE & MODO NUBE (AHORRO DE ESPACIO + CARPETA ORGANIZADA) ====================
const modalDrive = document.getElementById('modalDrive');
const btnOpenDriveModal = document.getElementById('btnOpenDriveModal');
const driveTopBtnLabel = document.getElementById('driveTopBtnLabel');
const dlStorageModeSelect = document.getElementById('dlStorageModeSelect');
const dlDriveWarningBanner = document.getElementById('dlDriveWarningBanner');
const btnDownloadSelectedText = document.getElementById('btnDownloadSelectedText');
const cardModeLocal = document.getElementById('cardModeLocal');
const cardModeDrive = document.getElementById('cardModeDrive');
const cardModeBoth = document.getElementById('cardModeBoth');

const driveAccountStepBox = document.getElementById('driveAccountStepBox');
const driveNotConnectedBox = document.getElementById('driveNotConnectedBox');
const driveConnectedBox = document.getElementById('driveConnectedBox');
const driveConnectedEmailText = document.getElementById('driveConnectedEmailText');
const driveConnectedAvatar = document.getElementById('driveConnectedAvatar');
const driveActiveFolderBadge = document.getElementById('driveActiveFolderBadge');

const driveSubfolderInput = document.getElementById('driveSubfolderInput');
const driveFolderInput = document.getElementById('driveFolderInput');
const btnLoginGoogleWindow = document.getElementById('btnLoginGoogleWindow');
const btnLoginGoogleText = document.getElementById('btnLoginGoogleText');

let pendingModalStorageMode = 'local';

function renderDriveStatusUI() {
  const account = (library.settings?.driveAccountName || '').trim();
  const rawMode = library.settings?.storageMode;
  const mode = (rawMode === 'drive' || rawMode === 'both') && account ? rawMode : 'local';
  const folderName = library.settings?.driveSubfolderName || 'SSpotify_Musica';

  if (btnOpenDriveModal) {
    btnOpenDriveModal.classList.toggle('drive-active', mode === 'drive' || mode === 'both');
  }
  if (driveTopBtnLabel) {
    if (mode === 'both') {
      driveTopBtnLabel.textContent = `🔄 Ambos (${account.split('@')[0]})`;
    } else if (mode === 'drive') {
      driveTopBtnLabel.textContent = `☁️ ${account.split('@')[0]}`;
    } else {
      driveTopBtnLabel.textContent = '💾 Local';
    }
  }
  if (dlStorageModeSelect) {
    dlStorageModeSelect.value = mode;
  }
  if (dlDriveWarningBanner) {
    dlDriveWarningBanner.classList.toggle('hidden', mode !== 'drive');
  }
  if (btnDownloadSelectedText) {
    if (mode === 'both') {
      btnDownloadSelectedText.textContent = `Guardar en Ambos (PC + Drive)`;
    } else if (mode === 'drive') {
      btnDownloadSelectedText.textContent = `Guardar en Drive (${folderName})`;
    } else {
      btnDownloadSelectedText.textContent = 'Descargar seleccionadas';
    }
  }
}

function updateModalAccountConnectedState(email, folderPathLabel) {
  const cleanEmail = (email || '').trim();
  const subName = driveSubfolderInput?.value.trim() || library.settings?.driveSubfolderName || 'SSpotify_Musica';
  if (cleanEmail) {
    driveNotConnectedBox?.classList.add('hidden');
    driveConnectedBox?.classList.remove('hidden');
    if (driveConnectedEmailText) driveConnectedEmailText.textContent = cleanEmail;
    if (driveConnectedAvatar) driveConnectedAvatar.textContent = cleanEmail.charAt(0).toUpperCase();
    if (driveActiveFolderBadge) {
      driveActiveFolderBadge.textContent = folderPathLabel || `Mi unidad / ${subName}`;
    }
    driveAccountStepBox?.classList.remove('needs-attention');
  } else {
    driveNotConnectedBox?.classList.remove('hidden');
    driveConnectedBox?.classList.add('hidden');
  }
}

function highlightAccountRequiredStep() {
  driveAccountStepBox?.classList.add('needs-attention');
  btnLoginGoogleWindow?.focus();
}

async function saveDriveSettingsSafe(payload) {
  try {
    if (window.soundVault?.saveDriveSettings) {
      return await window.soundVault.saveDriveSettings(payload);
    }
  } catch {}
  if (!library.settings) library.settings = {};
  Object.assign(library.settings, payload);
  localStorage.setItem('sspotify_drive_fallback', JSON.stringify(library.settings));
  return {
    ...library,
    organizedFolderPath: `Mi unidad / ${library.settings.driveSubfolderName || 'SSpotify_Musica'}`
  };
}

async function refreshDriveStatsInModal() {
  try {
    if (window.soundVault?.getStorageStats) {
      const stats = await window.soundVault.getStorageStats();
      if (stats) {
        const statLocalTracks = document.getElementById('statLocalTracks');
        const statLocalMB = document.getElementById('statLocalMB');
        const statDriveTracks = document.getElementById('statDriveTracks');
        if (statLocalTracks) statLocalTracks.textContent = stats.localCount;
        if (statLocalMB) statLocalMB.textContent = `${stats.localMB} MB`;
        if (statDriveTracks) statDriveTracks.textContent = stats.driveCount;
        if (stats.organizedFolderPath && driveActiveFolderBadge) {
          driveActiveFolderBadge.textContent = stats.organizedFolderPath;
        }
        return;
      }
    }
  } catch {}
  const tracks = library.tracks || [];
  const driveCount = tracks.filter((t) => t.storageMode === 'drive' || t.storageMode === 'both').length;
  const localCount = tracks.filter((t) => t.storageMode !== 'drive').length;
  const statLocalTracks = document.getElementById('statLocalTracks');
  const statDriveTracks = document.getElementById('statDriveTracks');
  if (statLocalTracks) statLocalTracks.textContent = String(localCount);
  if (statDriveTracks) statDriveTracks.textContent = String(driveCount);
}

function setModalModeCardSelection(mode) {
  const currentAccount = (library.settings?.driveAccountName || '').trim();
  if ((mode === 'drive' || mode === 'both') && !currentAccount) {
    showToast('⚠️ Primero inicia sesión con tu cuenta de Google Drive arriba');
    highlightAccountRequiredStep();
    pendingModalStorageMode = 'local';
  } else {
    pendingModalStorageMode = ['drive', 'both'].includes(mode) ? mode : 'local';
  }
  cardModeLocal?.classList.toggle('active', pendingModalStorageMode === 'local');
  cardModeDrive?.classList.toggle('active', pendingModalStorageMode === 'drive');
  cardModeBoth?.classList.toggle('active', pendingModalStorageMode === 'both');
}

async function openDriveSettingsModal(promptForAccountFirst = false) {
  modalDrive?.classList.remove('hidden');
  const settings = library.settings || {};
  const account = (settings.driveAccountName || '').trim();
  if (driveSubfolderInput) driveSubfolderInput.value = settings.driveSubfolderName || 'SSpotify_Musica';
  if (driveFolderInput) driveFolderInput.value = settings.driveFolder || '';

  updateModalAccountConnectedState(account);
  const currentMode = (settings.storageMode === 'drive' || settings.storageMode === 'both') && account
    ? settings.storageMode
    : 'local';
  setModalModeCardSelection(currentMode);
  if (promptForAccountFirst && !account) {
    highlightAccountRequiredStep();
  }
  await refreshDriveStatsInModal();
}

btnOpenDriveModal?.addEventListener('click', () => openDriveSettingsModal(false));
document.getElementById('btnConfigDriveFromBanner')?.addEventListener('click', () => openDriveSettingsModal(false));

document.getElementById('btnCloseDriveModal')?.addEventListener('click', () => {
  modalDrive?.classList.add('hidden');
});
document.getElementById('btnCloseDriveModalTop')?.addEventListener('click', () => {
  modalDrive?.classList.add('hidden');
});

driveSubfolderInput?.addEventListener('input', () => {
  const val = driveSubfolderInput.value.trim() || 'SSpotify_Musica';
  if (driveActiveFolderBadge) {
    driveActiveFolderBadge.textContent = `Mi unidad / ${val}`;
  }
});

// Iniciar sesión directamente con la página oficial OAuth 2.0 de Google Drive (contraseña + permisos)
btnLoginGoogleWindow?.addEventListener('click', async () => {
  if (btnLoginGoogleWindow) btnLoginGoogleWindow.disabled = true;
  if (btnLoginGoogleText) btnLoginGoogleText.textContent = 'Autorizando en Google...';
  showToast('Inicia sesión con tu contraseña y acepta los permisos de Google Drive en tu navegador...');

  try {
    if (window.soundVault?.loginDriveWindow) {
      const res = await window.soundVault.loginDriveWindow();
      if (res.ok && res.email && res.library) {
        library = res.library;
        const subfolder = library.settings?.driveSubfolderName || 'SSpotify_Musica';
        updateModalAccountConnectedState(res.email, `Mi unidad / ${subfolder}`);
        setModalModeCardSelection('drive');
        await refreshDriveStatsInModal();
        renderAll();
        showToast(`✅ Cuenta "${res.email}" verificada por Google • Carpeta "${subfolder}" creada en tu Drive`);
      } else {
        showToast(res?.error || 'Inicio de sesión cancelado');
      }
    }
  } catch (err) {
    showToast('No se pudo completar el inicio de sesión con Google');
  } finally {
    if (btnLoginGoogleWindow) btnLoginGoogleWindow.disabled = false;
    if (btnLoginGoogleText) btnLoginGoogleText.textContent = 'Iniciar sesión con Google Drive';
  }
});

// Cerrar sesión de Google Drive
document.getElementById('btnDisconnectDriveAccount')?.addEventListener('click', async () => {
  try {
    if (window.soundVault?.logoutDrive) {
      library = await window.soundVault.logoutDrive();
    } else {
      library = await saveDriveSettingsSafe({
        driveAccountName: '',
        storageMode: 'local'
      });
    }
  } catch {}
  updateModalAccountConnectedState('');
  setModalModeCardSelection('local');
  renderAll();
  showToast('Sesión de Google Drive cerrada. Modo Local activado.');
});

cardModeLocal?.addEventListener('click', () => setModalModeCardSelection('local'));
cardModeDrive?.addEventListener('click', () => setModalModeCardSelection('drive'));
cardModeBoth?.addEventListener('click', () => setModalModeCardSelection('both'));

// Selector rápido en la barra de descargas: exige primero tener cuenta autenticada
dlStorageModeSelect?.addEventListener('change', async () => {
  const wantedMode = ['drive', 'both'].includes(dlStorageModeSelect.value) ? dlStorageModeSelect.value : 'local';
  const currentAccount = (library.settings?.driveAccountName || '').trim();
  if ((wantedMode === 'drive' || wantedMode === 'both') && !currentAccount) {
    dlStorageModeSelect.value = 'local';
    showToast('⚠️ Primero inicia sesión con tu cuenta de Google Drive');
    openDriveSettingsModal(true);
    return;
  }
  library = await saveDriveSettingsSafe({ storageMode: wantedMode });
  renderAll();
  if (wantedMode === 'both') {
    showToast('🔄 Modo Ambos activado: se guardará en tu PC (Offline) y respaldará en Google Drive');
  } else if (wantedMode === 'drive') {
    const folder = library.settings?.driveSubfolderName || 'SSpotify_Musica';
    showToast(`☁️ Guardando en carpeta "${folder}" de Google Drive (Requiere internet)`);
  } else {
    showToast('💾 Modo Descarga Local activado (Disponible sin internet)');
  }
});

document.getElementById('btnPickDriveFolder')?.addEventListener('click', async () => {
  try {
    if (window.soundVault?.pickDriveFolder) {
      const res = await window.soundVault.pickDriveFolder();
      if (res.ok && res.folder) {
        if (driveFolderInput) driveFolderInput.value = res.folder;
        if (res.library) library = res.library;
        await refreshDriveStatsInModal();
        showToast(`📁 Carpeta organizada lista en: ${res.organizedPath || res.folder}`);
      }
    }
  } catch {}
});

document.getElementById('btnOpenOrganizedDriveFolder')?.addEventListener('click', async () => {
  try {
    if (window.soundVault?.openOrganizedDriveFolder) {
      await window.soundVault.openOrganizedDriveFolder();
      return;
    }
  } catch {}
  showToast('Carpeta Google Drive / ' + (driveSubfolderInput?.value || 'SSpotify_Musica'));
});

document.getElementById('btnFreeAllLocalSpace')?.addEventListener('click', async () => {
  const account = (library.settings?.driveAccountName || '').trim();
  if (!account) {
    showToast('⚠️ Primero inicia sesión con tu cuenta de Google Drive arriba');
    highlightAccountRequiredStep();
    return;
  }
  const folder = driveSubfolderInput?.value.trim() || library.settings?.driveSubfolderName || 'SSpotify_Musica';
  const confirmFree = confirm(
    `¿Mover todas tus canciones locales a la carpeta "${folder}" en tu Google Drive (${account}) y liberar el espacio en tu PC?\n\n⚠️ Recuerda que para reproducir música en Google Drive necesitarás conexión a internet.`
  );
  if (!confirmFree) return;
  try {
    if (window.soundVault?.freeLocalSpace) {
      const res = await window.soundVault.freeLocalSpace({ trackId: 'all' });
      if (res.ok && res.library) {
        library = res.library;
        await refreshDriveStatsInModal();
        renderAll();
        showToast(
          `☁️ ${res.movedCount} canciones organizadas en "${res.folderName}" (${res.freedMB} MB liberados en tu PC)`
        );
      }
    }
  } catch {}
});

document.getElementById('btnSyncPlaylistBoth')?.addEventListener('click', async () => {
  if (!currentFilterPlaylistId) return;
  const pl = (library.playlists || []).find((p) => p.id === currentFilterPlaylistId);
  if (!pl) return;
  const account = (library.settings?.driveAccountName || '').trim();
  if (!account) {
    showToast('⚠️ Primero inicia sesión con tu cuenta de Google Drive');
    openDriveSettingsModal(true);
    return;
  }
  showToast(`🔄 Sincronizando playlist "${pl.name}" en Ambos (PC + Google Drive)...`);
  downloadProgressBox.classList.remove('hidden');
  try {
    const res = await window.soundVault.syncDualMode({ playlistId: pl.id });
    if (res && res.ok && res.library) {
      library = res.library;
      renderAll();
      showToast(`✅ "${pl.name}" sincronizada (${res.syncedCount} canciones en PC y Google Drive)`);
    } else {
      showToast(res?.error || 'No se pudo sincronizar la playlist');
    }
  } catch {
    showToast('⚠️ Error al sincronizar la playlist');
  }
});

document.getElementById('btnSaveDriveSettings')?.addEventListener('click', async () => {
  const email = (library.settings?.driveAccountName || '').trim();
  if ((pendingModalStorageMode === 'drive' || pendingModalStorageMode === 'both') && !email) {
    showToast('⚠️ Primero inicia sesión con tu cuenta de Google Drive');
    highlightAccountRequiredStep();
    return;
  }
  const subfolder = driveSubfolderInput?.value.trim() || 'SSpotify_Musica';
  const saved = await saveDriveSettingsSafe({
    storageMode: pendingModalStorageMode,
    driveAccountName: email,
    driveSubfolderName: subfolder,
    driveFolder: driveFolderInput?.value.trim() || ''
  });
  library = saved;
  modalDrive?.classList.add('hidden');
  renderAll();
  if (pendingModalStorageMode === 'both') {
    showToast(
      `🔄 Modo Ambos activo (${email}): guarda en PC Offline y respalda en "${subfolder}"`
    );
  } else if (pendingModalStorageMode === 'drive') {
    showToast(
      `☁️ Google Drive activo (${email}) • Carpeta organizada: "${subfolder}"`
    );
  } else {
    showToast('💾 Almacenamiento Local en PC activado (Modo Offline)');
  }
});

// ==================== MENU CONTEXTUAL CLIC DERECHO & BORRADO RÁPIDO ====================
const customContextMenu = document.getElementById('customContextMenu');
const ctxTrackTitle = document.getElementById('ctxTrackTitle');
const ctxTrackArtist = document.getElementById('ctxTrackArtist');
const ctxActionPlay = document.getElementById('ctxActionPlay');
const ctxActionFolder = document.getElementById('ctxActionFolder');
const ctxActionDrive = document.getElementById('ctxActionDrive');
const ctxActionDriveText = document.getElementById('ctxActionDriveText');
const ctxActionDelete = document.getElementById('ctxActionDelete');

let contextMenuTarget = null;

function openContextMenu(x, y, data) {
  if (!customContextMenu) return;
  contextMenuTarget = data;
  if (ctxTrackTitle) ctxTrackTitle.textContent = data.title || 'Canción';
  if (ctxTrackArtist) ctxTrackArtist.textContent = data.artist || 'SSpotify';

  if (data.localTrack) {
    if (ctxActionFolder) ctxActionFolder.style.display = data.localTrack.filePath ? 'flex' : 'none';
    if (ctxActionDrive) {
      ctxActionDrive.style.display = 'flex';
      if (ctxActionDriveText) {
        ctxActionDriveText.textContent = data.localTrack.storageMode === 'drive' ? 'Descargar localmente' : 'Mover a Google Drive';
      }
    }
    if (ctxActionDelete) ctxActionDelete.style.display = 'flex';
  } else {
    if (ctxActionFolder) ctxActionFolder.style.display = 'none';
    if (ctxActionDrive) ctxActionDrive.style.display = 'none';
    if (ctxActionDelete) ctxActionDelete.style.display = 'none';
  }

  customContextMenu.classList.remove('hidden');
  const menuWidth = 230;
  const menuHeight = 220;
  const posX = Math.min(x, window.innerWidth - menuWidth - 10);
  const posY = Math.min(y, window.innerHeight - menuHeight - 10);
  customContextMenu.style.left = `${Math.max(10, posX)}px`;
  customContextMenu.style.top = `${Math.max(10, posY)}px`;
}

function closeContextMenu() {
  if (customContextMenu) customContextMenu.classList.add('hidden');
  contextMenuTarget = null;
}

window.addEventListener('click', (e) => {
  if (customContextMenu && !customContextMenu.contains(e.target)) {
    closeContextMenu();
  }
});
window.addEventListener('scroll', closeContextMenu, true);
window.addEventListener('resize', closeContextMenu);

ctxActionPlay?.addEventListener('click', () => {
  if (!contextMenuTarget) return;
  if (contextMenuTarget.localTrack) {
    const list = getVisibleTracks();
    const idx = list.findIndex((t) => t.id === contextMenuTarget.localTrack.id);
    if (idx !== -1) {
      startPlaybackFromList(list, idx);
    } else {
      startPlaybackFromList([contextMenuTarget.localTrack], 0);
    }
  } else if (contextMenuTarget.searchItem) {
    handlePlayOrDownloadSearchResult(contextMenuTarget.searchItem);
  }
  closeContextMenu();
});

ctxActionFolder?.addEventListener('click', () => {
  if (contextMenuTarget?.localTrack?.filePath) {
    window.soundVault.showInExplorer(contextMenuTarget.localTrack.filePath);
  }
  closeContextMenu();
});

ctxActionDrive?.addEventListener('click', async () => {
  if (!contextMenuTarget?.localTrack) return;
  const trk = contextMenuTarget.localTrack;
  closeContextMenu();
  if (trk.storageMode === 'drive') {
    showToast(`💾 Descargando "${trk.title}" localmente...`);
    triggerBatchDownload([
      {
        title: trk.title,
        artist: trk.artist,
        duration: trk.duration || 0,
        url: trk.sourceUrl || '',
        searchQuery: trk.searchQuery || `${trk.artist} - ${trk.title} audio`,
        thumbnail: trk.coverPath || ''
      }
    ], 'local');
  } else {
    if (!library.settings?.driveAccountName) {
      showToast('⚠️ Primero conecta tu cuenta de Google Drive.');
      openDriveSettingsModal(true);
      return;
    }
    const res = await window.soundVault.freeLocalSpace({ trackId: trk.id });
    if (res.ok && res.library) {
      library = res.library;
      renderAll();
      showToast(`☁️ "${trk.title}" movida a Google Drive (${res.freedMB} MB liberados)`);
    }
  }
});

ctxActionDelete?.addEventListener('click', async () => {
  if (!contextMenuTarget?.localTrack) return;
  const trk = contextMenuTarget.localTrack;
  closeContextMenu();
  await deleteLocalTrackFlow(trk);
});

async function deleteLocalTrackFlow(track) {
  if (!track || !track.id) return;
  const trackTitle = track.title;
  const currentPlaying = playbackQueue[currentQueueIndex];
  if (currentPlaying && currentPlaying.id === track.id) {
    if (playbackQueue.length > 1) {
      playNext();
    } else {
      try {
        audio.pause();
        audio.src = '';
      } catch {}
      npTitle.textContent = 'Selecciona una canción';
      npArtist.textContent = 'SSpotify';
      npCover.innerHTML = '<span>♫</span>';
    }
  }

  library = await window.soundVault.deleteTrack({
    trackId: track.id,
    deleteFile: true
  });

  renderAll();
  if (analyzedItems && analyzedItems.length) {
    renderAnalyzedItems();
  }
  showToast(`🗑️ "${trackTitle}" eliminada del equipo.`);
}

// ==================== MODAL DESCARGA EN CELULAR (APK + QR) ====================
const MOBILE_APK_DOWNLOAD_URL = 'https://github.com/iansitooas/SSpotify-App/releases/latest/download/SSpotify.apk';
const btnOpenMobileModal = document.getElementById('btnOpenMobileModal');
const modalMobile = document.getElementById('modalMobile');
const btnCloseMobileModal = document.getElementById('btnCloseMobileModal');
const mobileQrImg = document.getElementById('mobileQrImg');
const mobileDirectUrl = document.getElementById('mobileDirectUrl');
const btnCopyMobileUrl = document.getElementById('btnCopyMobileUrl');

btnOpenMobileModal?.addEventListener('click', () => {
  if (mobileDirectUrl) {
    mobileDirectUrl.textContent = MOBILE_APK_DOWNLOAD_URL;
    mobileDirectUrl.href = MOBILE_APK_DOWNLOAD_URL;
  }
  if (mobileQrImg) {
    mobileQrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(MOBILE_APK_DOWNLOAD_URL)}`;
  }
  modalMobile?.classList.remove('hidden');
});

mobileDirectUrl?.addEventListener('click', (e) => {
  if (window.soundVault?.openExternal) {
    e.preventDefault();
    window.soundVault.openExternal(MOBILE_APK_DOWNLOAD_URL);
  }
});

btnCopyMobileUrl?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(MOBILE_APK_DOWNLOAD_URL);
    showToast('🔗 Enlace de descarga copiado al portapapeles.');
  } catch {
    showToast('⚠️ No se pudo copiar el enlace.');
  }
});

btnCloseMobileModal?.addEventListener('click', () => {
  modalMobile?.classList.add('hidden');
});

modalMobile?.addEventListener('click', (e) => {
  if (e.target === modalMobile) {
    modalMobile.classList.add('hidden');
  }
});

// ==================== AVISO DE BIENVENIDA Y ALMACENAMIENTO (PRIMERA VEZ) ====================
const modalWelcomeNotice = document.getElementById('modalWelcomeNotice');
const btnWelcomeDismiss = document.getElementById('btnWelcomeDismiss');
const btnWelcomeConfigDrive = document.getElementById('btnWelcomeConfigDrive');

function checkAndShowWelcomeNotice() {
  const seenLocal = localStorage.getItem('sspotify_welcome_notice_seen');
  const seenSettings = library?.settings?.welcomeNoticeSeen;
  if (!seenLocal && !seenSettings) {
    if (modalWelcomeNotice) {
      modalWelcomeNotice.classList.remove('hidden');
    }
  }
}

function dismissWelcomeNotice(andOpenDrive = false) {
  try {
    localStorage.setItem('sspotify_welcome_notice_seen', 'true');
  } catch {}
  if (modalWelcomeNotice) {
    modalWelcomeNotice.classList.add('hidden');
  }
  saveDriveSettingsSafe({ welcomeNoticeSeen: true }).catch(() => {});
  if (andOpenDrive) {
    openDriveSettingsModal(true);
  }
}

btnWelcomeDismiss?.addEventListener('click', () => dismissWelcomeNotice(false));
btnWelcomeConfigDrive?.addEventListener('click', () => dismissWelcomeNotice(true));

// Inicializar tema, biblioteca y buscador de actualizaciones al arrancar
(async function init() {
  initSavedTheme();
  library = await window.soundVault.getLibrary();
  renderAll();
  loadUpdaterMetadata(true);
  checkAndShowWelcomeNotice();
})();
