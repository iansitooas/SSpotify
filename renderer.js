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
  if (window.__IS_TAURI__) {
    return `http://127.0.0.1:4848/local-file?path=${encodeURIComponent(filePath)}`;
  }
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
  if (save) {
    localStorage.setItem('sspotify_accent', hexColor);
    if (typeof scheduleCloudAutoPush === 'function') scheduleCloudAutoPush();
  }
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
    default: '#00000000',
    oled: '#00000000',
    midnight: '#060911'
  };
  const overlayColor = surfaceOverlayMap[surfaceMode] || '#00000000';
  window.soundVault?.setTitleBarOverlay?.({
    color: overlayColor,
    symbolColor: '#a8a8b3'
  });

  if (save) {
    localStorage.setItem('sspotify_surface', surfaceMode);
    if (typeof scheduleCloudAutoPush === 'function') scheduleCloudAutoPush();
  }
}

function initSavedTheme() {
  const savedAccent = localStorage.getItem('sspotify_accent') || '#dcf4ca';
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
    if (document.getElementById('viewDownloader')?.classList.contains('active')) {
      lastNonLyricsView = 'downloader';
    } else if (document.getElementById('viewHome')?.classList.contains('active')) {
      lastNonLyricsView = 'home';
    } else if (document.getElementById('viewLibrary')?.classList.contains('active')) {
      lastNonLyricsView = 'library';
    }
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
  if (viewName === 'downloader' || viewName === 'home' || viewName === 'library') {
    lastNonLyricsView = viewName;
  }

  if (viewName === 'downloader') {
    document.getElementById('viewDownloader').classList.add('active');
    document.getElementById('quickGoDownloadBtn')?.classList.add('active');
    stopVisualizerLoop();
  } else if (viewName === 'home') {
    document.getElementById('viewHome')?.classList.add('active');
    document.getElementById('btnHomeCircle')?.classList.add('active');
    document.getElementById('chipAllSongs')?.classList.add('active');
    stopVisualizerLoop();
    if (typeof renderHomeView === 'function') renderHomeView();
  } else {
    document.getElementById('viewLibrary').classList.add('active');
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
  refreshCloudAuthUI();
});

// ==================== CUENTA EN LA NUBE (SUPABASE) ====================
const cloudAuthStatusBadge = document.getElementById('cloudAuthStatusBadge');
const cloudAuthLoggedOut = document.getElementById('cloudAuthLoggedOut');
const cloudAuthLoggedIn = document.getElementById('cloudAuthLoggedIn');
const cloudAuthEmailInput = document.getElementById('cloudAuthEmail');
const cloudAuthPasswordInput = document.getElementById('cloudAuthPassword');
const cloudSupabaseUrlInput = document.getElementById('cloudSupabaseUrl');
const cloudSupabaseKeyInput = document.getElementById('cloudSupabaseKey');
const cloudAuthConfigDetails = document.getElementById('cloudAuthConfigDetails');
const cloudAuthUserEmail = document.getElementById('cloudAuthUserEmail');

let cloudLoggedIn = false;
let cloudAutoPushTimer = null;
let cloudSyncInFlight = false;
let isApplyingCloudPull = false;
let hasDoneInitialCloudPull = false;

function setCloudBadgeText(text, connected = true) {
  if (!cloudAuthStatusBadge) return;
  cloudAuthStatusBadge.textContent = text;
  cloudAuthStatusBadge.classList.toggle('connected', connected);
}

function buildCloudThemePayload() {
  return JSON.stringify({
    accent: localStorage.getItem('sspotify_accent') || '#dcf4ca',
    surface: localStorage.getItem('sspotify_surface') || 'default'
  });
}

let cloudPendingPush = false;
let cloudRetryTimer = null;

async function performCloudPush({ silent = false } = {}) {
  if (!cloudLoggedIn || !window.soundVault?.authSyncPush) {
    return { ok: false, skipped: true };
  }
  if (cloudSyncInFlight || isApplyingCloudPull) {
    // No perder cambios hechos mientras otra sincronización está en curso
    cloudPendingPush = true;
    return { ok: false, queued: true };
  }
  cloudSyncInFlight = true;
  clearTimeout(cloudRetryTimer);
  if (cloudLoggedIn) setCloudBadgeText('Sincronizando...', true);
  try {
    const recent = typeof getFluxRecentTracks === 'function' ? getFluxRecentTracks() : [];
    const res = await window.soundVault.authSyncPush({
      theme: buildCloudThemePayload(),
      recentJson: recent
    });
    if (res?.ok) {
      if (cloudLoggedIn) setCloudBadgeText('Sincronizado', true);
      if (!silent) showToast('Biblioteca subida a la nube');
    } else {
      if (cloudLoggedIn) setCloudBadgeText('Error al sincronizar', true);
      if (!silent) showToast(res?.error || 'Error al subir a la nube');
      if (silent && cloudLoggedIn) {
        cloudRetryTimer = setTimeout(() => performCloudPush({ silent: true }), 8000);
      }
    }
    return res;
  } finally {
    cloudSyncInFlight = false;
    if (cloudPendingPush && cloudLoggedIn && !isApplyingCloudPull) {
      cloudPendingPush = false;
      setTimeout(() => performCloudPush({ silent: true }), 400);
    }
  }
}

document.getElementById('btnCloudPushNow')?.addEventListener('click', () => {
  performCloudPush({ silent: false });
});
document.getElementById('btnCloudPullNow')?.addEventListener('click', () => {
  performCloudPull({ silent: false });
});

function scheduleCloudAutoPush() {
  if (!cloudLoggedIn || isApplyingCloudPull || !window.soundVault?.authSyncPush) return;
  clearTimeout(cloudAutoPushTimer);
  cloudAutoPushTimer = setTimeout(() => {
    performCloudPush({ silent: true });
  }, 3000);
}

async function performCloudPull({ silent = false, pushIfEmpty = false } = {}) {
  if (!cloudLoggedIn || !window.soundVault?.authSyncPull || cloudSyncInFlight) {
    return { ok: false, skipped: true };
  }
  cloudSyncInFlight = true;
  isApplyingCloudPull = true;
  setCloudBadgeText('Sincronizando...', true);
  try {
    const res = await window.soundVault.authSyncPull();
    if (!res?.ok) {
      setCloudBadgeText('Conectado', true);
      if (!silent) showToast(res?.error || 'Error al descargar de la nube');
      return res;
    }
    if (!res.found) {
      setCloudBadgeText('Conectado', true);
      if (pushIfEmpty) {
        isApplyingCloudPull = false;
        cloudSyncInFlight = false;
        return await performCloudPush({ silent: true });
      }
      if (!silent) showToast('Todavía no hay copia en la nube para esta cuenta');
      return res;
    }
    if (res.library) {
      library = res.library;
    }
    if (typeof res.theme === 'string' && res.theme.trim()) {
      try {
        const parsed = JSON.parse(res.theme);
        if (parsed?.accent) applyAccentColor(parsed.accent, true);
        if (parsed?.surface) applySurfaceTheme(parsed.surface, true);
      } catch {
        if (res.theme.startsWith('#')) applyAccentColor(res.theme, true);
      }
    }
    if (Array.isArray(res.recent) && typeof FLUX_RECENT_KEY === 'string') {
      try {
        localStorage.setItem(FLUX_RECENT_KEY, JSON.stringify(res.recent.slice(0, 24)));
      } catch {}
    }
    renderProfileUI();
    renderAll();
    if (typeof renderHomeView === 'function') renderHomeView();
    setCloudBadgeText('Sincronizado', true);
    if (!silent) showToast('Biblioteca sincronizada desde la nube');
    return res;
  } finally {
    isApplyingCloudPull = false;
    cloudSyncInFlight = false;
  }
}

function installCloudAutoSyncHooks() {
  if (!window.soundVault || window.soundVault.__cloudAutoSyncInstalled) return;
  window.soundVault.__cloudAutoSyncInstalled = true;
  const mutatingMethods = [
    'createPlaylist',
    'setPlaylistCover',
    'deletePlaylist',
    'toggleTrackInPlaylist',
    'addStreamTrackToPlaylist',
    'deleteTrack',
    'reorderPlaylistTracks',
    'reorderLibraryTracks',
    'updateProfile'
  ];
  for (const name of mutatingMethods) {
    const orig = window.soundVault[name];
    if (typeof orig !== 'function') continue;
    window.soundVault[name] = async (...args) => {
      const result = await orig.apply(window.soundVault, args);
      scheduleCloudAutoPush();
      return result;
    };
  }
}

installCloudAutoSyncHooks();

function applyCloudAuthStatus(status) {
  if (!cloudAuthStatusBadge) return;
  const st = status || {};
  const configured = Boolean(st.configured);
  const loggedIn = Boolean(st.loggedIn);
  cloudLoggedIn = loggedIn;

  cloudAuthStatusBadge.classList.toggle('connected', loggedIn);
  cloudAuthStatusBadge.classList.toggle('ready', configured && !loggedIn);

  if (loggedIn) {
    cloudAuthStatusBadge.textContent = 'Sincronizado';
    cloudAuthLoggedOut?.classList.add('hidden');
    cloudAuthLoggedIn?.classList.remove('hidden');
    if (cloudAuthUserEmail) cloudAuthUserEmail.textContent = st.email || st.userId || 'Cuenta conectada';
  } else {
    cloudAuthStatusBadge.textContent = configured ? 'Listo para entrar' : 'Sin configurar';
    cloudAuthLoggedOut?.classList.remove('hidden');
    cloudAuthLoggedIn?.classList.add('hidden');
    if (cloudSupabaseUrlInput && st.supabaseUrl && !cloudSupabaseUrlInput.value) {
      cloudSupabaseUrlInput.value = st.supabaseUrl;
    }
    if (cloudAuthConfigDetails && !configured) {
      cloudAuthConfigDetails.open = true;
    }
  }
}

async function refreshCloudAuthUI({ autoPull = false } = {}) {
  if (!window.soundVault?.authGetState) return;
  try {
    const st = await window.soundVault.authGetState();
    applyCloudAuthStatus(st);
    if (autoPull && st?.loggedIn && !hasDoneInitialCloudPull) {
      hasDoneInitialCloudPull = true;
      await performCloudPull({ silent: true, pushIfEmpty: true });
    }
  } catch {}
}

document.getElementById('btnCloudSaveConfig')?.addEventListener('click', async () => {
  const url = cloudSupabaseUrlInput?.value.trim() || '';
  const key = cloudSupabaseKeyInput?.value.trim() || '';
  if (!url || !key) {
    showToast('Ingresá Project URL y Anon Key de Supabase');
    return;
  }
  const res = await window.soundVault.authConfigure({ supabaseUrl: url, supabaseAnonKey: key });
  if (res?.ok) {
    applyCloudAuthStatus(res.status);
    if (cloudAuthConfigDetails) cloudAuthConfigDetails.open = false;
    showToast('Servidor Supabase guardado');
  } else {
    showToast(res?.error || 'No se pudo guardar el servidor');
  }
});

document.getElementById('btnCloudSignup')?.addEventListener('click', async () => {
  const email = cloudAuthEmailInput?.value.trim() || '';
  const password = cloudAuthPasswordInput?.value || '';
  if (!email || password.length < 6) {
    showToast('Ingresá un email válido y contraseña (mín. 6 caracteres)');
    return;
  }
  const btn = document.getElementById('btnCloudSignup');
  if (btn) btn.disabled = true;
  try {
    const username = profileUsernameInput?.value.trim() || library.profile?.username || 'Usuario';
    const res = await window.soundVault.authSignup({ email, password, username });
    if (res?.ok) {
      applyCloudAuthStatus(res.status);
      if (res.needsEmailConfirm) {
        showToast(res.message || 'Revisá tu email para confirmar la cuenta');
      } else {
        if (cloudAuthPasswordInput) cloudAuthPasswordInput.value = '';
        showToast('Cuenta creada e iniciada');
        await performCloudPull({ silent: true, pushIfEmpty: true });
      }
    } else {
      showToast(res?.error || 'No se pudo crear la cuenta');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('btnCloudLogin')?.addEventListener('click', async () => {
  const email = cloudAuthEmailInput?.value.trim() || '';
  const password = cloudAuthPasswordInput?.value || '';
  if (!email || !password) {
    showToast('Ingresá tu email y contraseña');
    return;
  }
  const btn = document.getElementById('btnCloudLogin');
  if (btn) btn.disabled = true;
  try {
    const res = await window.soundVault.authLogin({ email, password });
    if (res?.ok) {
      applyCloudAuthStatus(res.status);
      if (cloudAuthPasswordInput) cloudAuthPasswordInput.value = '';
      showToast('Sesión iniciada en la nube');
      await performCloudPull({ silent: true, pushIfEmpty: true });
    } else {
      showToast(res?.error || 'No se pudo iniciar sesión');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('btnCloudLogout')?.addEventListener('click', async () => {
  const res = await window.soundVault.authLogout();
  applyCloudAuthStatus(res?.status);
  showToast('Sesión cerrada');
});

async function handleCloudOAuth(provider, btnId) {
  const btn = document.getElementById(btnId);
  if (btn) btn.disabled = true;
  showToast(`Abriendo navegador para conectar con ${provider === 'google' ? 'Google' : 'Discord'}...`);
  try {
    const res = await window.soundVault.authOAuthLogin(provider);
    if (res?.ok) {
      applyCloudAuthStatus(res.status);
      showToast(`Sesión iniciada con ${provider === 'google' ? 'Google' : 'Discord'}`);
      await performCloudPull({ silent: true, pushIfEmpty: true });
    } else {
      showToast(res?.error || 'No se pudo iniciar sesión');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

document.getElementById('btnCloudGoogle')?.addEventListener('click', () => handleCloudOAuth('google', 'btnCloudGoogle'));

document.getElementById('btnCloudSyncPush')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnCloudSyncPush');
  if (btn) btn.disabled = true;
  try {
    await performCloudPush({ silent: false });
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('btnCloudSyncPull')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnCloudSyncPull');
  if (btn) btn.disabled = true;
  try {
    await performCloudPull({ silent: false, pushIfEmpty: false });
  } finally {
    if (btn) btn.disabled = false;
  }
});

refreshCloudAuthUI({ autoPull: true });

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

function extractItemVideoId(item) {
  if (!item) return '';
  if (item.videoId) return String(item.videoId).trim();
  const src = String(item.url || item.sourceUrl || '');
  const m = src.match(/(?:v=|youtu\.be\/|\/shorts\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

function isSameCanonicalTrack(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  if (a.filePath && b.filePath && a.filePath === b.filePath) return true;
  const va = extractItemVideoId(a);
  const vb = extractItemVideoId(b);
  if (va && vb && va === vb) return true;
  return false;
}

function findMatchingLocalTrack(item) {
  if (!item || !Array.isArray(library.tracks)) return null;
  if (item.id) {
    const byId = library.tracks.find((trk) => trk.id === item.id);
    if (byId) return byId;
  }
  const vid = extractItemVideoId(item);
  if (vid) {
    const byVid = library.tracks.find((trk) => extractItemVideoId(trk) === vid);
    if (byVid) return byVid;
  }
  if (item.filePath) {
    const byPath = library.tracks.find((trk) => trk.filePath && trk.filePath === item.filePath);
    if (byPath) return byPath;
  }
  return null;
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
    currentViewTag.textContent = 'PLAYLIST';
    currentViewTitle.textContent = pl ? pl.name : 'Playlist';
    currentViewSubtitle.textContent =
      pl?.description || `${pl ? pl.trackIds.length : 0} canciones`;

    btnChangeHeroCover.classList.remove('hidden');
    btnShareCurrentPlaylist.classList.remove('hidden');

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
    currentViewTag.textContent = 'BIBLIOTECA';
    currentViewTitle.textContent = 'Todas las Canciones';
    currentViewSubtitle.textContent = `${(library.tracks || []).length} canciones en tu biblioteca.`;
    heroPlaylistImg.classList.add('hidden');
    heroFallbackIcon.classList.remove('hidden');
    btnChangeHeroCover.classList.add('hidden');
    btnShareCurrentPlaylist.classList.add('hidden');
    btnDeleteCurrentPlaylist.classList.add('hidden');
  }

  const visible = getVisibleTracks();
  cachedVisibleTracks = visible;
  const offlinePlBtn = document.getElementById('btnOfflineCurrentPlaylist');
  if (offlinePlBtn) {
    const allOffline = visible.length > 0 && visible.every((t) => Boolean(t.filePath));
    offlinePlBtn.classList.toggle('hidden', visible.length === 0);
    offlinePlBtn.classList.toggle('is-offline', allOffline);
    offlinePlBtn.title = allOffline
      ? 'Disponible offline'
      : 'Descargar esta lista para escuchar offline';
    offlinePlBtn.innerHTML = allOffline
      ? `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`
      : `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"></path><polyline points="7 10 12 15 17 10"></polyline><path d="M5 20h14"></path></svg>`;
  }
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
    if (typeof attachHoverPrefetch === 'function') {
      attachHoverPrefetch(row, track);
    }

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
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.55;"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`;

    const playlistOptions = (library.playlists || [])
      .map((p) => {
        const inPl = p.trackIds.includes(track.id);
        return `<option value="${p.id}">${inPl ? '✓ ' : '+ '}${p.name}</option>`;
      })
      .join('');

    const isOffline = Boolean(track.filePath);
    const offlineDotHtml = isOffline
      ? `<span class="liner-offline-dot-badge" title="Disponible offline"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg></span>`
      : '';

    row.innerHTML = `
      <div class="track-num">${isPlayingThis ? '▶' : idx + 1}</div>
      <div class="track-main">
        <div class="track-thumb">${coverHtml}</div>
        <div class="track-title-text" title="${track.title}">${track.title}</div>
      </div>
      <div class="track-artist-col" title="${track.artist}">
        <span>${track.artist}</span>
      </div>
      <div class="track-actions-col">
        ${offlineDotHtml}
        <button class="btn-move-track-up" title="Subir posición">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5">
            <polyline points="18 15 12 9 6 15"></polyline>
          </svg>
        </button>
        <button class="btn-move-track-down" title="Bajar posición">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <button class="liner-dots-btn btn-track-more" title="Opciones">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <circle cx="5" cy="12" r="1.8"></circle>
            <circle cx="12" cy="12" r="1.8"></circle>
            <circle cx="19" cy="12" r="1.8"></circle>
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

  if (e.target.closest('.btn-track-more')) {
    e.stopPropagation();
    const btn = e.target.closest('.btn-track-more');
    const r = btn.getBoundingClientRect();
    openContextMenu(r.left - 180, r.bottom + 6, {
      title: track.title,
      artist: track.artist,
      trackId: track.id,
      localTrack: track,
      searchItem: null
    });
    return;
  }

  if (e.target.closest('.btn-folder')) {
    window.soundVault.showInExplorer(track.filePath);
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

let lastPrecachedPlaylistId = '';

function renderAll() {
  renderProfileUI();
  renderSidebarPlaylists();
  renderTracksTable();
  updateFavButtonState();
  if (analyzedItems.length > 0) {
    renderAnalyzedItems();
  }
  // Pre-cargar automáticamente en caché LRU toda la playlist al abrirla
  if (
    currentFilterPlaylistId &&
    currentFilterPlaylistId !== lastPrecachedPlaylistId &&
    window.soundVault?.precacheTracks
  ) {
    lastPrecachedPlaylistId = currentFilterPlaylistId;
    const vis = getVisibleTracks();
    if (vis.length) {
      window.soundVault.precacheTracks(vis.slice(0, 150)).catch(() => {});
    }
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
let isSmartVolumeEnabled = false;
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
  if (typeof recordFluxRecentTrack === 'function') {
    recordFluxRecentTrack(track);
  }
  const coverSrc = track.coverPath
    ? (/^https?:\/\//i.test(track.coverPath) ? track.coverPath : toFileUrl(track.coverPath))
    : track.thumbnailUrl || track.thumbnail || '';
  npCover.innerHTML = coverSrc
    ? `<img src="${coverSrc}" decoding="async" alt="" />`
    : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.55;"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`;

  updatePlayingRowHighlight();
  updateFavButtonState();
  syncDesktopPresenceAndMediaSession(true);
  if (document.getElementById('viewLyrics')?.classList.contains('active')) {
    loadLyricsForPcTrack(track);
  } else {
    resetPcLyricsViewForTrack(track);
  }

  const offlineMatch = track.filePath ? track : findMatchingLocalTrack(track);
  const effectiveFilePath = offlineMatch?.filePath || '';
  if (effectiveFilePath && !track.filePath) {
    track.filePath = effectiveFilePath;
    if (offlineMatch.coverPath && !track.coverPath) track.coverPath = offlineMatch.coverPath;
  }
  const needsStream = !effectiveFilePath;

  if (needsStream) {
    const directVid = window.__IS_TAURI__ ? extractItemVideoId(track) : '';
    if (directVid) {
      const directUrl = `http://127.0.0.1:4848/stream-proxy/${encodeURIComponent(directVid)}?title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}`;
      audio.crossOrigin = 'anonymous';
      audio.src = directUrl;
      npArtist.textContent = track.artist;
    } else {
      npArtist.textContent = `${track.artist} • ⚡ Cargando...`;
      let res;
      try {
        res = await window.soundVault.resolveStreamUrl(track);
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
      npArtist.textContent = `${track.artist}${res.cached ? ' • ⚡ Caché' : ''}`;
    }
  } else {
    const localSrc = toFileUrl(effectiveFilePath);
    if (localSrc.startsWith('http')) audio.crossOrigin = 'anonymous';
    else audio.removeAttribute('crossorigin');
    audio.src = localSrc;
    npArtist.textContent = `${track.artist} • Offline`;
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
      syncDesktopPresenceAndMediaSession(true);
      // Pre-cargar en caché LRU las próximas 3 canciones de la cola para skips instantáneos (0 ms)
      if (window.soundVault?.precacheTracks && playbackQueue.length > 1) {
        const upcoming = [];
        for (let step = 1; step <= 3; step++) {
          const nextIdx = (currentQueueIndex + step) % playbackQueue.length;
          if (nextIdx !== currentQueueIndex && playbackQueue[nextIdx]) {
            upcoming.push(playbackQueue[nextIdx]);
          }
        }
        if (upcoming.length) {
          window.soundVault.precacheTracks(upcoming).catch(() => {});
        }
      }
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
    navigator.mediaSession.setActionHandler('stop', () => {
      if (!audio.paused) audio.pause();
      audio.currentTime = 0;
      syncDesktopPresenceAndMediaSession(true);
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
  // Si falló el archivo offline (borrado o corrupto), caer automáticamente a streaming
  if (track && track.filePath && pcStreamRecoveryCount < 1) {
    pcStreamRecoveryCount++;
    track.filePath = '';
    const tokenAtErr = playRequestToken;
    try {
      const directVid = window.__IS_TAURI__ ? extractItemVideoId(track) : '';
      const streamTarget = directVid
        ? `http://127.0.0.1:4848/stream-proxy/${encodeURIComponent(directVid)}?title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}`
        : (await window.soundVault.resolveStreamUrl(track))?.streamUrl;
      if (tokenAtErr !== playRequestToken) return;
      if (streamTarget) {
        audio.crossOrigin = 'anonymous';
        audio.src = streamTarget;
        npArtist.textContent = track.artist;
        audio.playbackRate = parseFloat(playbackSpeedSelect.value || '1');
        audio.play().catch(() => {});
        return;
      }
    } catch {}
  }
  const isRemoteStream = track && !track.filePath;
  if (isRemoteStream && pcStreamRecoveryCount < 1) {
    pcStreamRecoveryCount++;
    const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const tokenAtErr = playRequestToken;
    try {
      const fresh = await window.soundVault.resolveStreamUrl(track, { forceRefresh: true });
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
    if (action === 'toggle-play' || action === 'play-pause') {
      togglePlay();
      showToast(audio.paused ? '⏸ Pausa' : '▶ Reproduciendo');
    } else if (action === 'play') {
      if (audio.paused) togglePlay();
    } else if (action === 'next-track' || action === 'next') {
      playNext();
      showToast('⏭ Canción siguiente');
    } else if (action === 'prev-track' || action === 'previous') {
      playPrev();
      showToast('⏮ Canción anterior');
    } else if (action === 'pause' || action === 'stop') {
      if (!audio.paused) {
        audio.pause();
        if (activeJamRoom) broadcastJamTrackState('pause');
      }
      if (action === 'stop') {
        audio.currentTime = 0;
        showToast('⏹ Detenido');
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
    coverBox.innerHTML = coverSrc ? `<img src="${coverSrc}" alt="" />` : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.55;"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>';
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

function addTrackToPlaybackQueue(track) {
  if (!track) return;
  if (!playbackQueue.length || currentQueueIndex < 0) {
    startPlaybackFromList([track], 0);
    showToast(`▶ Reproduciendo "${track.title}"`);
    return;
  }
  const insertAt = Math.min(playbackQueue.length, currentQueueIndex + 1);
  playbackQueue.splice(insertAt, 0, track);
  renderQueuePopover();
  showToast(`➕ "${track.title}" agregada a la cola`);
}

function renderQueuePopover() {
  if (!queuePopoverList) return;
  queuePopoverList.innerHTML = '';
  const headerTitle = document.getElementById('queueHeaderTitle');
  const upcomingCount = Math.max(0, playbackQueue.length - currentQueueIndex - 1);
  if (headerTitle) {
    headerTitle.textContent = upcomingCount > 0 ? `Cola (${upcomingCount} sig.)` : 'Cola de reproducción';
  }
  if (!playbackQueue.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:18px; text-align:center; font-size:12px; color:#b3b3b3;';
    empty.textContent = 'No hay canciones en la cola.';
    queuePopoverList.appendChild(empty);
    return;
  }
  const start = Math.max(0, currentQueueIndex);
  const slice = playbackQueue.slice(start, start + 40);
  slice.forEach((trk, offset) => {
    const absIdx = start + offset;
    const isCurrent = absIdx === currentQueueIndex;

    if (offset === 0) {
      const lbl = document.createElement('div');
      lbl.className = 'sp-queue-section-label';
      lbl.textContent = 'Reproduciendo ahora';
      queuePopoverList.appendChild(lbl);
    } else if (offset === 1) {
      const lbl = document.createElement('div');
      lbl.className = 'sp-queue-section-label';
      lbl.textContent = 'A continuación';
      queuePopoverList.appendChild(lbl);
    }

    const row = document.createElement('div');
    row.className = 'sp-queue-item' + (isCurrent ? ' current' : '');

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

    if (!isCurrent) {
      const actions = document.createElement('div');
      actions.className = 'sp-queue-actions';

      if (absIdx > currentQueueIndex + 1) {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'sp-queue-act-btn';
        upBtn.title = 'Subir en la cola';
        upBtn.textContent = '↑';
        upBtn.onclick = (ev) => {
          ev.stopPropagation();
          const tmp = playbackQueue[absIdx - 1];
          playbackQueue[absIdx - 1] = playbackQueue[absIdx];
          playbackQueue[absIdx] = tmp;
          renderQueuePopover();
        };
        actions.appendChild(upBtn);
      }
      if (absIdx < playbackQueue.length - 1) {
        const dnBtn = document.createElement('button');
        dnBtn.type = 'button';
        dnBtn.className = 'sp-queue-act-btn';
        dnBtn.title = 'Bajar en la cola';
        dnBtn.textContent = '↓';
        dnBtn.onclick = (ev) => {
          ev.stopPropagation();
          const tmp = playbackQueue[absIdx + 1];
          playbackQueue[absIdx + 1] = playbackQueue[absIdx];
          playbackQueue[absIdx] = tmp;
          renderQueuePopover();
        };
        actions.appendChild(dnBtn);
      }

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'sp-queue-act-btn sp-queue-rm-btn';
      rmBtn.title = 'Quitar de la cola';
      rmBtn.textContent = '✕';
      rmBtn.onclick = (ev) => {
        ev.stopPropagation();
        playbackQueue.splice(absIdx, 1);
        renderQueuePopover();
      };
      actions.appendChild(rmBtn);
      row.appendChild(actions);
    }

    row.addEventListener('click', () => {
      currentQueueIndex = absIdx;
      playCurrentQueueItem();
      renderQueuePopover();
    });
    queuePopoverList.appendChild(row);
  });
}

document.getElementById('btnClearQueue')?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (currentQueueIndex >= 0 && playbackQueue[currentQueueIndex]) {
    playbackQueue = [playbackQueue[currentQueueIndex]];
    currentQueueIndex = 0;
  } else {
    playbackQueue = [];
    currentQueueIndex = -1;
  }
  renderQueuePopover();
  showToast('Cola limpiada');
});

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
        videoId: track.videoId || '',
        title: track.title,
        artist: track.artist,
        duration: track.duration || 0,
        thumbnailUrl: track.thumbnailUrl || '',
        sourceUrl: track.sourceUrl || '',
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
    if (playbackQueue[currentQueueIndex]) {
      broadcastJamTrackState('track-change');
    }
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
    } else {
      // Reproducción instantánea en streaming para sincronizar la Jam sin esperar descargas
      const streamTrack = buildStreamTrackFromSearchItem(msg.track);
      jamPendingSeekSec = msg.currentTime || 0;
      startPlaybackFromList([streamTrack], 0, true);
      showToast(`🎧 ${msg.senderName} puso "${streamTrack.title}"`);
    }
  }
}

// ==================== GITHUB AUTO-UPDATER (100% AUTOMÁTICO CON REINICIO) ====================
const updateAvailableBanner = document.getElementById('updateAvailableBanner');
const updateBannerText = document.getElementById('updateBannerText');
const appVersionBadge = document.getElementById('appVersionBadge');

async function loadUpdaterMetadata(silentCheck = false, autoInstall = false) {
  const info = await window.soundVault.getUpdaterInfo();
  const curVer = info.version || info.localVersion || '';
  if (appVersionBadge && curVer) appVersionBadge.textContent = `v${curVer}`;

  const res = await window.soundVault.checkForUpdates();
  if (res.ok && res.hasUpdate) {
    updateBannerText.textContent = `¡Nueva actualización v${res.remoteVersion} disponible!`;
    updateAvailableBanner.classList.remove('hidden');
    if (autoInstall) {
      showToast(`⬇️ Descargando Flux v${res.remoteVersion}...`);
      const applied = await window.soundVault.applyUpdate();
      if (!applied?.ok) {
        showToast(`Error al descargar actualización: ${applied?.error || 'Intenta de nuevo'}`);
      } else {
        showToast(`Instalando Flux v${res.remoteVersion}...`);
      }
    } else if (!silentCheck) {
      showToast(`Actualización v${res.remoteVersion} disponible`);
    }
  } else if (!silentCheck) {
    if (!res.ok) {
      showToast(`No se pudo comprobar actualizaciones: ${res.error || 'Sin conexión'}`);
    } else {
      showToast(`Flux ya está en la última versión (v${curVer})`);
    }
  }
}

document.getElementById('btnOpenUpdaterModal')?.addEventListener('click', () => {
  showToast('Buscando actualizaciones de Flux...');
  loadUpdaterMetadata(false, true);
});

document.getElementById('btnInstallUpdateNow')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnInstallUpdateNow');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Descargando instalador...';
  }
  showToast('⬇️ Descargando nueva versión de Flux...');
  const res = await window.soundVault.applyUpdate();
  if (!res?.ok) {
    showToast(`Error al actualizar: ${res?.error || 'Intenta nuevamente'}`);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Actualizar ahora';
    }
  }
});

// Comprobar actualizaciones automáticamente cada 2 minutos en segundo plano
setInterval(() => {
  loadUpdaterMetadata(true);
}, 120000);

// ==================== BUSCADOR Y DESCARGADOR ESTILO SPOTIFY ====================
let searchPrefetchTimer = null;
downloadInput.addEventListener('input', () => {
  const val = downloadInput.value.trim();
  btnClearOmniSearch.classList.toggle('hidden', !val);
  if (searchPrefetchTimer) clearTimeout(searchPrefetchTimer);
  if (val.length >= 4 && !/^https?:\/\//i.test(val) && window.soundVault?.prefetchSearch) {
    searchPrefetchTimer = setTimeout(() => {
      window.soundVault.prefetchSearch(val).catch(() => {});
    }, 320);
  }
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

  lastAnalyzedIsArtistPlaylist = false;
  const { collectionTitle, items, sourceType, targetPlaylistCleanName, artist } = res.data;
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
  renderArtistPlaylistBanner(artist || null);

  const isCollectionSource =
    sourceType.includes('playlist') ||
    sourceType.includes('album') ||
    sourceType === 'shared-playlist';
  const searchBatchBar = document.getElementById('searchBatchBar');
  if (searchBatchBar) {
    searchBatchBar.classList.toggle('hidden', !isCollectionSource);
  }
  if (isCollectionSource) {
    chkCreatePlaylist.checked = true;
    targetPlaylistNameInput.value = targetPlaylistCleanName || collectionTitle;
  } else {
    chkCreatePlaylist.checked = false;
    targetPlaylistNameInput.value = '';
  }

  renderAnalyzedItems(isCollectionSource);
}

function renderArtistPlaylistBanner(artist) {
  const banner = document.getElementById('artistPlaylistBanner');
  if (!banner) return;
  if (!artist || !artist.name || !window.soundVault?.getArtistTracks) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="liner-artist-banner-left">
      ${
        artist.thumbnail
          ? `<img class="liner-artist-avatar" src="${artist.thumbnail}" loading="lazy" decoding="async" alt="" />`
          : `<div class="liner-artist-avatar liner-artist-avatar-ph">♫</div>`
      }
      <div class="liner-artist-meta">
        <span class="liner-artist-pill">ARTISTA • PLAYLIST COMPLETA</span>
        <h3 class="liner-artist-name">${artist.name}</h3>
        <p class="liner-artist-sub">${artist.subscribers || 'Todas sus canciones en una playlist'}</p>
      </div>
    </div>
    <div class="liner-artist-actions">
      <button type="button" class="liner-artist-play-btn" id="btnArtistPlayAll">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
        <span>Reproducir todo</span>
      </button>
      <button type="button" class="liner-artist-open-btn" id="btnArtistOpenPlaylist">
        <span>Ver todas las canciones</span>
      </button>
    </div>
  `;

  banner.querySelector('#btnArtistPlayAll')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openArtistPlaylist(artist, true);
  });
  banner.querySelector('#btnArtistOpenPlaylist')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openArtistPlaylist(artist, false);
  });
  banner.onclick = () => openArtistPlaylist(artist, false);
}

async function openArtistPlaylist(artist, autoPlay = false) {
  if (!artist || !window.soundVault?.getArtistTracks) return;
  showToast(`Cargando canciones de ${artist.name}...`);
  const res = await window.soundVault.getArtistTracks(artist);
  if (!res?.ok || !res?.data?.items?.length) {
    showToast(`No se pudieron cargar las canciones de ${artist.name}`);
    return;
  }

  const { collectionTitle, items, targetPlaylistCleanName } = res.data;
  lastAnalyzedIsArtistPlaylist = true;
  analyzedItems = items.map((item) => ({ ...item, selected: true }));

  analyzedCollectionTitle.textContent = collectionTitle;
  analyzedCountText.textContent = `${analyzedItems.length} canciones de ${artist.name}`;

  const banner = document.getElementById('artistPlaylistBanner');
  if (banner) {
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div class="liner-artist-banner-left">
        ${
          artist.thumbnail
            ? `<img class="liner-artist-avatar" src="${artist.thumbnail}" loading="lazy" decoding="async" alt="" />`
            : `<div class="liner-artist-avatar liner-artist-avatar-ph">♫</div>`
        }
        <div class="liner-artist-meta">
          <span class="liner-artist-pill">PLAYLIST DEL ARTISTA</span>
          <h3 class="liner-artist-name">${artist.name}</h3>
          <p class="liner-artist-sub">${analyzedItems.length} canciones listas para reproducir en streaming</p>
        </div>
      </div>
      <div class="liner-artist-actions">
        <button type="button" class="liner-artist-play-btn" id="btnArtistPlaylistPlay">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
          <span>Reproducir todo</span>
        </button>
        <button type="button" class="liner-artist-open-btn" id="btnArtistSavePlaylist">
          <span>+ Guardar como playlist</span>
        </button>
      </div>
    `;

    const playArtistQueue = () => {
      const streamQueue = analyzedItems.map((it) => findMatchingLocalTrack(it) || buildStreamTrackFromSearchItem(it));
      if (!streamQueue.length) return;
      isShuffle = false;
      btnShuffleToggle?.classList.remove('active');
      startPlaybackFromList(streamQueue, 0);
      showToast(`▶ Reproduciendo playlist de ${artist.name} (${streamQueue.length} temas en orden)`);
    };

    banner.querySelector('#btnArtistPlaylistPlay')?.addEventListener('click', (e) => {
      e.stopPropagation();
      playArtistQueue();
    });

    banner.querySelector('#btnArtistSavePlaylist')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const plName = targetPlaylistCleanName || artist.name;
      library = await window.soundVault.createPlaylist({
        name: plName,
        description: `Lo mejor de ${artist.name}`,
        coverPath: ''
      });
      const created = (library.playlists || [])[library.playlists.length - 1];
      if (created) {
        for (const it of analyzedItems) {
          library = await window.soundVault.addStreamTrackToPlaylist({
            playlistId: created.id,
            item: it
          });
        }
        renderSidebarPlaylists();
        showToast(`✓ Playlist "${plName}" guardada (${analyzedItems.length} temas)`);
      }
    });
    banner.onclick = null;
  }

  const searchBatchBar = document.getElementById('searchBatchBar');
  if (searchBatchBar) searchBatchBar.classList.add('hidden');

  renderAnalyzedItems(false);

  if (autoPlay && analyzedItems.length) {
    const streamQueue = analyzedItems.map((it) => findMatchingLocalTrack(it) || buildStreamTrackFromSearchItem(it));
    isShuffle = false;
    btnShuffleToggle?.classList.remove('active');
    startPlaybackFromList(streamQueue, 0);
  }
}

let lastAnalyzedIsArtistPlaylist = false;

function buildStreamTrackFromSearchItem(item) {
  const ytMatch = String(item?.url || item?.sourceUrl || '').match(
    /(?:v=|youtu\.be\/|\/shorts\/)([A-Za-z0-9_-]{11})/
  );
  const vid = item?.videoId || (ytMatch ? ytMatch[1] : '');
  return {
    id: vid ? `stm_${vid}` : `stm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    videoId: vid,
    title: item?.title || 'Canción',
    artist: item?.artist || 'YouTube Music',
    duration: Number(item?.duration) || 0,
    filePath: '',
    storageMode: 'stream',
    sourceUrl: item?.url || item?.sourceUrl || (vid ? `https://www.youtube.com/watch?v=${vid}` : ''),
    searchQuery: item?.searchQuery || `${item?.artist || ''} - ${item?.title || ''} audio`,
    coverPath: '',
    thumbnailUrl: item?.thumbnail || item?.thumbnailUrl || (vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : '')
  };
}

function handlePlayOrDownloadSearchResult(item, idx = -1) {
  if (lastAnalyzedIsArtistPlaylist && analyzedItems.length > 0) {
    const targetIdx = idx >= 0 ? idx : Math.max(0, analyzedItems.indexOf(item));
    const artistQueue = analyzedItems.map((it) => findMatchingLocalTrack(it) || buildStreamTrackFromSearchItem(it));
    isShuffle = false;
    btnShuffleToggle?.classList.remove('active');
    startPlaybackFromList(artistQueue, targetIdx);
    return;
  }
  const existing = findMatchingLocalTrack(item);
  if (existing && existing.filePath) {
    startPlaybackWithRecommendations(existing, item);
    showToast(`▶ Reproduciendo "${existing.title}" (Offline)`);
  } else {
    // Reproducción instantánea en streaming (con caché LRU automática, sin descargar antes)
    const streamTrack = existing || buildStreamTrackFromSearchItem(item);
    startPlaybackWithRecommendations(streamTrack, item);
  }
}

let lastAnalyzedIsCollection = false;

function renderAnalyzedItems(isCollection = lastAnalyzedIsCollection) {
  lastAnalyzedIsCollection = Boolean(isCollection);
  topResultCard.innerHTML = '';
  analyzedItemsList.innerHTML = '';

  if (!analyzedItems.length) return;

  const top = analyzedItems[0];
  const topLocal = findMatchingLocalTrack(top);
  const topOffline = Boolean(topLocal && topLocal.filePath);
  topResultCard.innerHTML = `
    <button class="liner-dots-btn liner-top-dots-btn" id="btnTopResultMore" title="Opciones">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
        <circle cx="5" cy="12" r="1.8"></circle>
        <circle cx="12" cy="12" r="1.8"></circle>
        <circle cx="19" cy="12" r="1.8"></circle>
      </svg>
    </button>
    ${
      top.thumbnail
        ? `<img class="sp-top-thumb" src="${top.thumbnail}" loading="lazy" decoding="async" alt="" />`
        : `<div class="sp-top-thumb"></div>`
    }
    <div class="sp-top-title" title="${top.title}">${top.title}</div>
    <div class="sp-top-sub">
      <span>${top.artist}</span>
      ${top.duration ? `<span>• ${formatDuration(top.duration)}</span>` : ''}
      ${topOffline ? `<span class="sp-top-pill">Offline</span>` : ''}
    </div>
    <button class="sp-top-play-fab" title="Reproducir ahora">
      <svg viewBox="0 0 24 24" fill="currentColor">
        <polygon points="6 4 20 12 6 20 6 4"></polygon>
      </svg>
    </button>
  `;

  topResultCard.onclick = (e) => {
    if (e.target.closest('#btnTopResultMore')) return;
    handlePlayOrDownloadSearchResult(top, 0);
  };
  topResultCard.querySelector('#btnTopResultMore')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const currentMatch = findMatchingLocalTrack(top);
    openContextMenu(r.left - 170, r.bottom + 6, {
      title: top.title,
      artist: top.artist,
      trackId: currentMatch ? currentMatch.id : null,
      localTrack: currentMatch,
      searchItem: top
    });
  });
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
  if (typeof attachHoverPrefetch === 'function') {
    attachHoverPrefetch(topResultCard, top);
  }

  const frag = document.createDocumentFragment();
  analyzedItems.forEach((item, idx) => {
    const localMatch = findMatchingLocalTrack(item);
    const isOfflineSaved = Boolean(localMatch && localMatch.filePath);
    const div = document.createElement('div');
    div.className = 'analyzed-item';
    div.innerHTML = `
      <div class="analyzed-item-left">
        ${lastAnalyzedIsCollection ? `<input type="checkbox" class="item-chk" ${item.selected ? 'checked' : ''} />` : ''}
        <div class="analyzed-thumb-wrap" title="Reproducir ahora">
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
        ${
          isOfflineSaved
            ? `<span class="liner-offline-dot-badge" title="Disponible offline"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg></span>`
            : ''
        }
        ${item.duration ? `<span class="analyzed-duration">${formatDuration(item.duration)}</span>` : ''}
        <button class="liner-dots-btn btn-search-more" title="Opciones">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <circle cx="5" cy="12" r="1.8"></circle>
            <circle cx="12" cy="12" r="1.8"></circle>
            <circle cx="19" cy="12" r="1.8"></circle>
          </svg>
        </button>
      </div>
    `;

    const chk = div.querySelector('.item-chk');
    if (chk) {
      chk.addEventListener('change', (e) => {
        analyzedItems[idx].selected = e.target.checked;
      });
    }

    div.querySelector('.analyzed-thumb-wrap').addEventListener('click', () => {
      handlePlayOrDownloadSearchResult(item, idx);
    });
    div.querySelector('.analyzed-item-meta').addEventListener('click', () => {
      handlePlayOrDownloadSearchResult(item, idx);
    });

    div.querySelector('.btn-search-more').addEventListener('click', (e) => {
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      const currentMatch = findMatchingLocalTrack(item);
      openContextMenu(r.left - 180, r.bottom + 6, {
        title: item.title,
        artist: item.artist,
        trackId: currentMatch ? currentMatch.id : null,
        localTrack: currentMatch,
        searchItem: item
      });
    });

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

    if (typeof attachHoverPrefetch === 'function') {
      attachHoverPrefetch(div, item);
    }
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

  if (!playlistName && dedupedItems.length > 0) {
    const allMatched = dedupedItems
      .map((it) => findMatchingLocalTrack(it))
      .filter((t) => t && t.filePath);
    if (allMatched.length === dedupedItems.length) {
      startPlaybackWithRecommendations(allMatched[0], dedupedItems[0]);
      showToast(`▶ Reproduciendo "${allMatched[0].title}" (ya descargada offline)`);
      return;
    }
  }

  isDownloading = true;
  downloadProgressBox.classList.remove('hidden');

  const res = await window.soundVault.startDownload({
    items: dedupedItems,
    playlistName,
    storageMode: 'local'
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
  } else {
    showToast(`💾 Descarga offline lista (${res.downloadedCount} MP3 en tu biblioteca)`);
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

// ==================== MINI DESCARGA OFFLINE DE PLAYLIST ====================
document.getElementById('btnOfflineCurrentPlaylist')?.addEventListener('click', () => {
  const visible = getVisibleTracks();
  const missing = visible.filter((t) => !t.filePath);
  if (!missing.length) {
    showToast('✓ Toda esta lista ya está disponible offline.');
    return;
  }
  const items = missing.map((t) => ({
    videoId: t.videoId || '',
    title: t.title,
    artist: t.artist,
    duration: t.duration || 0,
    url: t.sourceUrl || '',
    searchQuery: t.searchQuery || `${t.artist} - ${t.title} audio`,
    thumbnail: t.thumbnailUrl || t.coverPath || ''
  }));
  showToast(`↓ Guardando ${items.length} canción(es) para escuchar offline...`);
  triggerBatchDownload(items);
});

// ==================== MENU DE 3 PUNTITOS / CLIC DERECHO & GUARDAR EN PLAYLIST ====================
const customContextMenu = document.getElementById('customContextMenu');
const ctxTrackTitle = document.getElementById('ctxTrackTitle');
const ctxTrackArtist = document.getElementById('ctxTrackArtist');
const ctxActionPlay = document.getElementById('ctxActionPlay');
const ctxActionAddToQueue = document.getElementById('ctxActionAddToQueue');
const ctxActionAddToPlaylist = document.getElementById('ctxActionAddToPlaylist');
const ctxActionFolder = document.getElementById('ctxActionFolder');
const ctxActionOffline = document.getElementById('ctxActionOffline');
const ctxActionOfflineText = document.getElementById('ctxActionOfflineText');
const ctxDeleteDivider = document.getElementById('ctxDeleteDivider');
const ctxActionDelete = document.getElementById('ctxActionDelete');

const modalAddToPlaylist = document.getElementById('modalAddToPlaylist');
const atpTrackSubtitle = document.getElementById('atpTrackSubtitle');
const atpNewPlaylistInput = document.getElementById('atpNewPlaylistInput');
const btnAtpCreateAndAdd = document.getElementById('btnAtpCreateAndAdd');
const atpPlaylistList = document.getElementById('atpPlaylistList');

let contextMenuTarget = null;
let addToPlaylistTarget = null;

function openContextMenu(x, y, data) {
  if (!customContextMenu) return;
  contextMenuTarget = data;
  if (ctxTrackTitle) ctxTrackTitle.textContent = data.title || 'Canción';
  if (ctxTrackArtist) ctxTrackArtist.textContent = data.artist || 'SSpotify';

  const hasOfflineFile = Boolean(data.localTrack && data.localTrack.filePath);
  if (ctxActionFolder) ctxActionFolder.style.display = hasOfflineFile ? 'flex' : 'none';
  if (ctxActionOffline) {
    ctxActionOffline.style.display = hasOfflineFile ? 'none' : 'flex';
    if (ctxActionOfflineText) ctxActionOfflineText.textContent = 'Descargar offline';
  }
  if (ctxActionDelete) ctxActionDelete.style.display = data.localTrack ? 'flex' : 'none';
  if (ctxDeleteDivider) ctxDeleteDivider.style.display = data.localTrack ? 'block' : 'none';

  customContextMenu.classList.remove('hidden');
  const menuWidth = 225;
  const menuHeight = 230;
  const posX = Math.min(x, window.innerWidth - menuWidth - 10);
  const posY = Math.min(y, window.innerHeight - menuHeight - 10);
  customContextMenu.style.left = `${Math.max(10, posX)}px`;
  customContextMenu.style.top = `${Math.max(10, posY)}px`;
}

function closeContextMenu() {
  if (customContextMenu) customContextMenu.classList.add('hidden');
  contextMenuTarget = null;
}

function renderAddToPlaylistModalList() {
  if (!atpPlaylistList || !addToPlaylistTarget) return;
  const targetTrack = addToPlaylistTarget.localTrack || findMatchingLocalTrack(addToPlaylistTarget.searchItem);
  const pls = library.playlists || [];
  atpPlaylistList.innerHTML = '';

  if (!pls.length) {
    atpPlaylistList.innerHTML = `<div style="font-size:12.5px;color:var(--sp-subdued);padding:8px 4px;">Aún no tienes playlists. Crea una arriba.</div>`;
    return;
  }

  pls.forEach((pl) => {
    const inPl = Boolean(targetTrack && Array.isArray(pl.trackIds) && pl.trackIds.includes(targetTrack.id));
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `liner-atp-item ${inPl ? 'in-playlist' : ''}`;
    btn.innerHTML = `
      <div>
        <div class="liner-atp-item-name">${pl.name}</div>
        <div class="liner-atp-item-count">${(pl.trackIds || []).length} canciones</div>
      </div>
      <span class="liner-atp-check">${inPl ? '✓' : ''}</span>
    `;
    btn.addEventListener('click', async () => {
      await addOrToggleTargetInPlaylist(pl.id, pl.name);
    });
    atpPlaylistList.appendChild(btn);
  });
}

async function addOrToggleTargetInPlaylist(playlistId, playlistName) {
  if (!addToPlaylistTarget) return;
  const existing = addToPlaylistTarget.localTrack || findMatchingLocalTrack(addToPlaylistTarget.searchItem);
  if (existing) {
    library = await window.soundVault.toggleTrackInPlaylist({
      playlistId,
      trackId: existing.id
    });
    addToPlaylistTarget.localTrack = (library.tracks || []).find((t) => t.id === existing.id) || existing;
  } else if (addToPlaylistTarget.searchItem) {
    library = await window.soundVault.addStreamTrackToPlaylist({
      playlistId,
      item: addToPlaylistTarget.searchItem
    });
    addToPlaylistTarget.localTrack = findMatchingLocalTrack(addToPlaylistTarget.searchItem);
  }
  renderAll();
  renderAddToPlaylistModalList();
  showToast(`✓ "${addToPlaylistTarget.title}" guardada en "${playlistName}"`);
}

function openAddToPlaylistModal(target) {
  if (!target || !modalAddToPlaylist) return;
  addToPlaylistTarget = { ...target };
  if (atpTrackSubtitle) {
    atpTrackSubtitle.textContent = `${target.title || 'Canción'}${target.artist ? ' • ' + target.artist : ''}`;
  }
  if (atpNewPlaylistInput) atpNewPlaylistInput.value = '';
  renderAddToPlaylistModalList();
  modalAddToPlaylist.classList.remove('hidden');
}

document.getElementById('btnCloseAtpModal')?.addEventListener('click', () => {
  modalAddToPlaylist?.classList.add('hidden');
});
modalAddToPlaylist?.addEventListener('click', (e) => {
  if (e.target === modalAddToPlaylist) modalAddToPlaylist.classList.add('hidden');
});

btnAtpCreateAndAdd?.addEventListener('click', async () => {
  const name = (atpNewPlaylistInput?.value || '').trim();
  if (!name) {
    atpNewPlaylistInput?.focus();
    return;
  }
  library = await window.soundVault.createPlaylist({ name, description: '', coverPath: '' });
  const created = (library.playlists || []).slice().reverse().find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (atpNewPlaylistInput) atpNewPlaylistInput.value = '';
  if (created) {
    await addOrToggleTargetInPlaylist(created.id, created.name);
  } else {
    renderAll();
    renderAddToPlaylistModalList();
  }
});

atpNewPlaylistInput?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnAtpCreateAndAdd?.click();
});

ctxActionAddToPlaylist?.addEventListener('click', () => {
  if (!contextMenuTarget) return;
  const target = { ...contextMenuTarget };
  closeContextMenu();
  openAddToPlaylistModal(target);
});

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

ctxActionAddToQueue?.addEventListener('click', () => {
  if (!contextMenuTarget) return;
  const track =
    contextMenuTarget.localTrack ||
    findMatchingLocalTrack(contextMenuTarget.searchItem) ||
    buildStreamTrackFromSearchItem(contextMenuTarget.searchItem);
  closeContextMenu();
  addTrackToPlaybackQueue(track);
});

document.getElementById('btnSaveStreamPlaylist')?.addEventListener('click', async () => {
  const selected = analyzedItems.filter((it) => it.selected);
  if (!selected.length) {
    showToast('Selecciona al menos una canción');
    return;
  }
  const plName =
    targetPlaylistNameInput.value.trim() ||
    analyzedCollectionTitle.textContent.trim() ||
    'Playlist Importada';
  showToast(`Guardando "${plName}" (${selected.length} canciones)...`);
  library = await window.soundVault.createPlaylist({
    name: plName,
    description: `Importada en modo streaming (${selected.length} canciones)`,
    coverPath: ''
  });
  const created = (library.playlists || [])[library.playlists.length - 1];
  if (created) {
    for (const it of selected) {
      library = await window.soundVault.addStreamTrackToPlaylist({
        playlistId: created.id,
        item: it
      });
    }
    renderSidebarPlaylists();
    showToast(`✓ Playlist "${plName}" lista para streaming (${selected.length} temas)`);
    if (window.soundVault?.precacheTracks) {
      window.soundVault.precacheTracks(selected.slice(0, 8)).catch(() => {});
    }
  }
});

ctxActionFolder?.addEventListener('click', () => {
  if (contextMenuTarget?.localTrack?.filePath) {
    window.soundVault.showInExplorer(contextMenuTarget.localTrack.filePath);
  }
  closeContextMenu();
});

ctxActionOffline?.addEventListener('click', async () => {
  const target = contextMenuTarget?.searchItem || contextMenuTarget?.localTrack;
  if (!target) return;
  closeContextMenu();
  showToast(`💾 Descargando "${target.title}" offline...`);
  triggerBatchDownload([
    {
      videoId: target.videoId || '',
      title: target.title,
      artist: target.artist,
      duration: target.duration || 0,
      url: target.url || target.sourceUrl || '',
      searchQuery: target.searchQuery || `${target.artist} - ${target.title} audio`,
      thumbnail: target.thumbnail || target.thumbnailUrl || target.coverPath || ''
    }
  ]);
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
      npCover.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.55;"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>';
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

// ==================== FLUX HOME VIEW (INICIO ESTILO SPOTIFY + LINER) ====================
const FLUX_RECENT_KEY = 'flux_recent_history_v1';
let activeHomeFilter = 'all';

const RADIO_PALETTES = [
  'linear-gradient(155deg, #ffb085 0%, #ff8c5a 100%)',
  'linear-gradient(155deg, #fef08a 0%, #facc15 100%)',
  'linear-gradient(155deg, #e9d5ff 0%, #c084fc 100%)',
  'linear-gradient(155deg, #c7d2fe 0%, #818cf8 100%)',
  'linear-gradient(155deg, #a7f3d0 0%, #34d399 100%)',
  'linear-gradient(155deg, #fde68a 0%, #eab308 100%)'
];

const FLUX_MINI_SVG =
  '<svg width="13" height="15" viewBox="0 0 32 36" fill="currentColor"><path d="M6 16.5C6 12.6 8.3 9.7 12.2 7.8L27 1.2V5.8C27 9.1 25.1 11.7 21.5 13.4L6 20.6V16.5Z"/><path d="M6 24.4C6 20.8 8.2 18.2 11.8 16.5L23.5 11.2V15.4C23.5 18.4 21.7 20.8 18.4 22.3L6 28V24.4Z"/><path d="M6 31.6C6 28.5 7.9 26.3 11 24.9L16.2 22.5V26.2C16.2 29.1 14.5 31.2 11.5 32.6L6 35V31.6Z"/></svg>';

const PLAY_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>';

function getFluxRecentTracks() {
  try {
    const arr = JSON.parse(localStorage.getItem(FLUX_RECENT_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function recordFluxRecentTrack(track) {
  if (!track || !track.title) return;
  try {
    const vid = extractItemVideoId(track);
    const key = vid || track.id || `${track.artist}-${track.title}`;
    const entry = {
      id: track.id || (vid ? `stm_${vid}` : `rec_${Date.now()}`),
      videoId: vid,
      title: track.title,
      artist: track.artist || 'Flux',
      duration: track.duration || 0,
      filePath: track.filePath || '',
      coverPath: track.coverPath || '',
      thumbnailUrl: track.thumbnailUrl || track.thumbnail || (vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : ''),
      sourceUrl: track.sourceUrl || track.url || (vid ? `https://www.youtube.com/watch?v=${vid}` : ''),
      playedAt: Date.now()
    };
    const prev = getFluxRecentTracks().filter((x) => {
      const xKey = extractItemVideoId(x) || x.id || `${x.artist}-${x.title}`;
      return xKey !== key;
    });
    prev.unshift(entry);
    localStorage.setItem(FLUX_RECENT_KEY, JSON.stringify(prev.slice(0, 24)));
    if (document.getElementById('viewHome')?.classList.contains('active')) {
      renderHomeView();
    }
  } catch {}
}

const FLUX_ARTIST_PHOTOS_KEY = 'flux_artist_photos_v1';
let fluxArtistPhotoCache = {};
try {
  fluxArtistPhotoCache = JSON.parse(localStorage.getItem(FLUX_ARTIST_PHOTOS_KEY) || '{}') || {};
} catch {
  fluxArtistPhotoCache = {};
}
const fluxArtistPhotoInflight = new Set();

function saveArtistPhotoCache() {
  try {
    localStorage.setItem(FLUX_ARTIST_PHOTOS_KEY, JSON.stringify(fluxArtistPhotoCache));
  } catch {}
}

function getSharedPlaylistCoverUrls() {
  const counts = new Map();
  for (const t of library.tracks || []) {
    const u = String(t.thumbnailUrl || t.coverPath || '').trim();
    if (u && /^https?:\/\//i.test(u)) {
      counts.set(u, (counts.get(u) || 0) + 1);
    }
  }
  const shared = new Set();
  for (const [u, c] of counts.entries()) {
    // Si la misma URL HTTP aparece en 3+ canciones distintas (o es imagen custom de playlist de Spotify), es foto de playlist, no de la canción
    if (c >= 3 || u.includes('image-cdn-ak.spotifycdn.com') || u.includes('mosaic.scdn.co')) {
      shared.add(u);
    }
  }
  return shared;
}

function getTrackCoverSrcForHome(t, sharedSet = null) {
  if (!t) return '';
  const vid = extractItemVideoId(t);
  const rawCover = t.coverPath
    ? (/^https?:\/\//i.test(t.coverPath) ? t.coverPath : toFileUrl(t.coverPath))
    : (t.thumbnailUrl || t.thumbnail || '');
  const isSharedPlPhoto = Boolean(
    rawCover &&
      (rawCover.includes('image-cdn-ak.spotifycdn.com') ||
        rawCover.includes('mosaic.scdn.co') ||
        (sharedSet && sharedSet.has(rawCover)))
  );
  if (isSharedPlPhoto) {
    return vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : '';
  }
  if (rawCover) return rawCover;
  return vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : '';
}

function requestArtistPhotoIfNeeded(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key || fluxArtistPhotoCache[key] || fluxArtistPhotoInflight.has(key) || !window.soundVault?.getArtistPhoto) {
    return;
  }
  fluxArtistPhotoInflight.add(key);
  window.soundVault
    .getArtistPhoto(name)
    .then((res) => {
      if (res?.ok && res.thumbnail) {
        fluxArtistPhotoCache[key] = res.thumbnail;
        saveArtistPhotoCache();
        if (document.getElementById('viewHome')?.classList.contains('active')) {
          renderHomeView();
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      fluxArtistPhotoInflight.delete(key);
    });
}

function getPlaylistCoversForHome(pl) {
  if (pl.coverPath) {
    return [/^https?:\/\//i.test(pl.coverPath) ? pl.coverPath : toFileUrl(pl.coverPath)];
  }
  const map = new Map((library.tracks || []).map((t) => [t.id, t]));
  const covers = [];
  for (const tid of pl.trackIds || []) {
    const tr = map.get(tid);
    const c = getTrackCoverSrcForHome(tr);
    if (c && !covers.includes(c)) covers.push(c);
    if (covers.length >= 4) break;
  }
  return covers;
}

function buildCoverHtml(covers, isQuick) {
  if (covers.length >= 4) {
    const cls = isQuick ? 'flux-quick-collage' : 'flux-media-collage';
    return `<div class="${cls}">${covers.slice(0, 4).map((c) => `<img src="${c}" loading="lazy" decoding="async" alt="" />`).join('')}</div>`;
  }
  if (covers.length >= 1) {
    return `<img src="${covers[0]}" loading="lazy" decoding="async" alt="" />`;
  }
  return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="opacity:0.55;"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`;
}

function openPlaylistFromHome(playlistId, autoPlay = false) {
  currentFilterPlaylistId = playlistId;
  renderAll();
  switchView('library');
  if (autoPlay) {
    const list = getVisibleTracks();
    if (list.length) startPlaybackFromList(list, 0);
  }
}

async function startRadioStationFromHome(artistName) {
  if (!artistName) return;
  showToast(`📻 Iniciando Radio de ${artistName}...`);
  try {
    if (window.soundVault?.getArtistTracks) {
      const res = await window.soundVault.getArtistTracks({ name: artistName, browseId: '' });
      if (res?.ok && res?.data?.items?.length) {
        const list = res.data.items.map((it) => findMatchingLocalTrack(it) || buildStreamTrackFromSearchItem(it));
        startPlaybackFromList(list, 0);
        showToast(`📻 Radio de ${artistName} (${list.length} canciones)`);
        return;
      }
    }
    const res = await window.soundVault.analyzeSource(artistName);
    if (res?.ok && res?.data?.items?.length) {
      const list = res.data.items.map((it) => findMatchingLocalTrack(it) || buildStreamTrackFromSearchItem(it));
      startPlaybackFromList(list, 0);
    }
  } catch {
    showToast(`No se pudo iniciar la radio de ${artistName}`);
  }
}

function renderHomeView() {
  const quickGrid = document.getElementById('homeQuickGrid');
  const recentRow = document.getElementById('homeRecentRow');
  const radiosRow = document.getElementById('homeRadiosRow');
  const secRecent = document.getElementById('homeSectionRecent');
  const secRadios = document.getElementById('homeSectionRadios');
  if (!quickGrid || !recentRow || !radiosRow) return;

  const playlists = library.playlists || [];
  const recentTracks = getFluxRecentTracks();
  const libTracks = library.tracks || [];
  const userName = library.profile?.username || 'ti';
  const sharedPlCovers = getSharedPlaylistCoverUrls();

  // 1. 4x2 Quick Grid (playlists + canciones recientes)
  const quickEntries = [];
  if (activeHomeFilter === 'all' || activeHomeFilter === 'playlists') {
    playlists.forEach((pl) => {
      quickEntries.push({
        type: 'playlist',
        id: pl.id,
        title: pl.name,
        covers: getPlaylistCoversForHome(pl)
      });
    });
  }
  if (activeHomeFilter === 'all' || activeHomeFilter === 'music') {
    const pool = recentTracks.length ? recentTracks : libTracks;
    for (const tr of pool) {
      if (quickEntries.length >= 8) break;
      const trCov = getTrackCoverSrcForHome(tr, sharedPlCovers);
      quickEntries.push({
        type: 'track',
        track: tr,
        title: tr.title,
        covers: trCov ? [trCov] : []
      });
    }
  }
  if (!quickEntries.length && activeHomeFilter !== 'radios') {
    ['Top Hits Global', 'Reggaeton Mix', 'Chill Vibes', 'Trap Argentino'].forEach((q) => {
      quickEntries.push({ type: 'radio', artist: q, title: q, covers: [] });
    });
  }

  quickGrid.innerHTML = '';
  quickEntries.slice(0, 8).forEach((entry) => {
    const card = document.createElement('div');
    card.className = 'flux-quick-card';
    card.innerHTML = `
      <div class="flux-quick-cover">${buildCoverHtml(entry.covers, true)}</div>
      <div class="flux-quick-title" title="${entry.title}">${entry.title}</div>
      <button type="button" class="flux-quick-play" title="Reproducir">${PLAY_ICON_SVG}</button>
    `;
    const playBtn = card.querySelector('.flux-quick-play');
    if (entry.type === 'playlist') {
      card.onclick = () => openPlaylistFromHome(entry.id, false);
      playBtn.onclick = (e) => {
        e.stopPropagation();
        openPlaylistFromHome(entry.id, true);
      };
    } else if (entry.type === 'track') {
      const playIt = () => startPlaybackWithRecommendations(entry.track, entry.track);
      card.onclick = playIt;
      playBtn.onclick = (e) => {
        e.stopPropagation();
        playIt();
      };
    } else {
      const playRad = () => startRadioStationFromHome(entry.artist);
      card.onclick = playRad;
      playBtn.onclick = (e) => {
        e.stopPropagation();
        playRad();
      };
    }
    quickGrid.appendChild(card);
  });

  // 2. Volver a escuchar
  if (secRecent) {
    secRecent.classList.toggle('hidden', activeHomeFilter === 'radios');
  }
  recentRow.innerHTML = '';
  const recentCards = [];
  if (activeHomeFilter === 'all' || activeHomeFilter === 'playlists') {
    playlists.slice(0, 4).forEach((pl) => {
      recentCards.push({
        type: 'playlist',
        id: pl.id,
        title: pl.name,
        sub: `De ${userName} • ${(pl.trackIds || []).length} canciones`,
        covers: getPlaylistCoversForHome(pl)
      });
    });
  }
  if (activeHomeFilter === 'all' || activeHomeFilter === 'music') {
    const srcPool = recentTracks.length ? recentTracks : libTracks;
    srcPool.slice(0, 8).forEach((tr) => {
      const trCov = getTrackCoverSrcForHome(tr, sharedPlCovers);
      const artKey = String(tr.artist || '').split(/,|•|ft\.|feat\./i)[0].trim().toLowerCase();
      const fallbackArt = !trCov && artKey ? fluxArtistPhotoCache[artKey] || '' : '';
      if (!trCov && artKey) requestArtistPhotoIfNeeded(String(tr.artist || '').split(/,|•|ft\.|feat\./i)[0].trim());
      recentCards.push({
        type: 'track',
        track: tr,
        title: tr.title,
        sub: tr.artist || 'Flux',
        covers: (trCov || fallbackArt) ? [trCov || fallbackArt] : []
      });
    });
  }

  recentCards.slice(0, 6).forEach((item) => {
    const card = document.createElement('div');
    card.className = 'flux-media-card';
    card.innerHTML = `
      <div class="flux-media-cover-wrap">
        ${buildCoverHtml(item.covers, false)}
        <button type="button" class="flux-media-fab" title="Reproducir">${PLAY_ICON_SVG}</button>
      </div>
      <div class="flux-media-title" title="${item.title}">${item.title}</div>
      <div class="flux-media-sub" title="${item.sub}">${item.sub}</div>
    `;
    const fab = card.querySelector('.flux-media-fab');
    if (item.type === 'playlist') {
      card.onclick = () => openPlaylistFromHome(item.id, false);
      fab.onclick = (e) => {
        e.stopPropagation();
        openPlaylistFromHome(item.id, true);
      };
    } else {
      const go = () => startPlaybackWithRecommendations(item.track, item.track);
      card.onclick = go;
      fab.onclick = (e) => {
        e.stopPropagation();
        go();
      };
    }
    recentRow.appendChild(card);
  });

  // 3. Estaciones recomendadas (Radio cards basadas en tus artistas favoritos)
  if (secRadios) {
    secRadios.classList.toggle('hidden', activeHomeFilter === 'playlists');
  }
  radiosRow.innerHTML = '';

  const artistMap = new Map();
  const allTracks = [...recentTracks, ...libTracks];
  for (const tr of allTracks) {
    const rawArtist = String(tr.artist || '').split(/,|•|ft\.|feat\./i)[0].trim();
    if (!rawArtist || rawArtist.length < 2 || /^(youtube|flux|sspotify|artista|desconocido)$/i.test(rawArtist)) {
      continue;
    }
    const key = rawArtist.toLowerCase();
    if (!artistMap.has(key)) {
      // Usar SIEMPRE foto real del artista (nunca la foto de la playlist)
      const cachedArtPhoto = fluxArtistPhotoCache[key] || '';
      if (!cachedArtPhoto) requestArtistPhotoIfNeeded(rawArtist);
      artistMap.set(key, {
        name: rawArtist,
        cover: cachedArtPhoto,
        desc: `Con ${rawArtist} y artistas similares`
      });
    }
    if (artistMap.size >= 6) break;
  }

  const fallbackArtists = [
    { name: 'Bad Bunny', cover: '', desc: 'Con Feid, Rauw Alejandro, Mora y más' },
    { name: 'Duki', cover: '', desc: 'Con YSY A, Neo Pistea, Emilia y más' },
    { name: 'Anuel AA', cover: '', desc: 'Con Ozuna, Myke Towers, Arcángel y más' },
    { name: 'The Weeknd', cover: '', desc: 'Con Travis Scott, SZA, Dua Lipa y más' },
    { name: 'Emilia', cover: '', desc: 'Con Tini, María Becerra, Nicki Nicole y más' },
    { name: 'Feid', cover: '', desc: 'Con Karol G, Quevedo, Mora y más' }
  ];
  for (const fb of fallbackArtists) {
    if (artistMap.size >= 6) break;
    const key = fb.name.toLowerCase();
    if (!artistMap.has(key)) {
      const cached = fluxArtistPhotoCache[key] || '';
      if (!cached) requestArtistPhotoIfNeeded(fb.name);
      artistMap.set(key, { ...fb, cover: cached });
    }
  }

  const radioList = Array.from(artistMap.values()).slice(0, 6);
  const distinctArtistPhotos = radioList.map((r) => r.cover).filter(Boolean);

  radioList.forEach((rad, i) => {
    const bg = RADIO_PALETTES[i % RADIO_PALETTES.length];
    const otherPhotos = distinctArtistPhotos.filter((p) => p !== rad.cover);
    const sideL = otherPhotos[i % otherPhotos.length] || '';
    const sideR = otherPhotos[(i + 1) % otherPhotos.length] || '';
    const card = document.createElement('div');
    card.className = 'flux-radio-card';
    card.innerHTML = `
      <div class="flux-radio-art" style="background: ${bg};">
        <div class="flux-radio-top">
          ${FLUX_MINI_SVG}
          <span class="flux-radio-badge">RADIO</span>
        </div>
        <div class="flux-radio-circles">
          ${sideL ? `<img class="flux-radio-side left" src="${sideL}" loading="lazy" decoding="async" alt="" />` : ''}
          ${
            rad.cover
              ? `<img class="flux-radio-center" src="${rad.cover}" loading="lazy" decoding="async" alt="" />`
              : `<div class="flux-radio-center">${rad.name.charAt(0).toUpperCase()}</div>`
          }
          ${sideR ? `<img class="flux-radio-side right" src="${sideR}" loading="lazy" decoding="async" alt="" />` : ''}
        </div>
        <div class="flux-radio-name" title="${rad.name}">${rad.name}</div>
        <button type="button" class="flux-media-fab" title="Escuchar Radio">${PLAY_ICON_SVG}</button>
      </div>
      <div class="flux-radio-desc">${rad.desc}</div>
    `;
    card.onclick = () => startRadioStationFromHome(rad.name);
    radiosRow.appendChild(card);
  });

  // Pre-cargar en caché LRU las primeras 6 canciones de Inicio al abrir Flux
  if (!homeInitialPrecacheDone && window.soundVault?.precacheTracks) {
    const toPrecache = [];
    for (const e of quickEntries) {
      if (e.type === 'track' && e.track) toPrecache.push(e.track);
    }
    for (const c of recentCards) {
      if (c.type === 'track' && c.track) toPrecache.push(c.track);
    }
    if (toPrecache.length) {
      homeInitialPrecacheDone = true;
      window.soundVault.precacheTracks(toPrecache.slice(0, 6)).catch(() => {});
    }
  }
}

let homeInitialPrecacheDone = false;
const hoverPrefetchedVids = new Set();

function attachHoverPrefetch(el, track) {
  if (!el || !track || track.filePath || !window.soundVault?.prefetchTrack) return;
  const vid = extractItemVideoId(track);
  if (!vid || hoverPrefetchedVids.has(vid)) return;
  let timer = null;
  el.addEventListener('mouseenter', () => {
    if (hoverPrefetchedVids.has(vid)) return;
    timer = setTimeout(() => {
      hoverPrefetchedVids.add(vid);
      window.soundVault.prefetchTrack(vid, track.title || '', track.artist || '').catch(() => {});
    }, 30);
  });
  el.addEventListener('mouseleave', () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

document.getElementById('homeFilterChips')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.flux-home-chip');
  if (!btn) return;
  activeHomeFilter = btn.getAttribute('data-home-filter') || 'all';
  document.querySelectorAll('.flux-home-chip').forEach((b) => {
    b.classList.toggle('active', b === btn);
  });
  renderHomeView();
});

document.getElementById('btnHomeRecentAll')?.addEventListener('click', () => {
  currentFilterPlaylistId = null;
  renderAll();
  switchView('library');
});

document.getElementById('btnHomeRadiosAll')?.addEventListener('click', () => {
  switchView('downloader');
  downloadInput?.focus();
});

// Pre-cachear todas las playlists y biblioteca del usuario en segundo plano al abrir Flux
function precacheAllUserPlaylists() {
  if (!window.soundVault?.precacheTracks) return;
  const trackMap = new Map((library.tracks || []).map((t) => [t.id, t]));
  const ordered = [];
  const seenIds = new Set();

  for (const pl of library.playlists || []) {
    for (const tid of pl.trackIds || []) {
      if (seenIds.has(tid)) continue;
      const tr = trackMap.get(tid);
      if (tr && !tr.filePath) {
        seenIds.add(tid);
        ordered.push(tr);
      }
    }
  }
  for (const tr of library.tracks || []) {
    if (ordered.length >= 200) break;
    if (!tr.filePath && !seenIds.has(tr.id)) {
      seenIds.add(tr.id);
      ordered.push(tr);
    }
  }
  if (ordered.length) {
    window.soundVault.precacheTracks(ordered.slice(0, 200)).catch(() => {});
  }
}

// Inicializar tema, biblioteca y buscador de actualizaciones al arrancar
(async function init() {
  initSavedTheme();
  library = await window.soundVault.getLibrary();
  renderAll();
  switchView('home');
  loadUpdaterMetadata(true);
  setTimeout(precacheAllUserPlaylists, 1200);
})();
