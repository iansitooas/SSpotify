// Puente automático Tauri v2 -> window.soundVault (permite correr el mismo UI Liner en Rust + WebView2)
(function initTauriBridge() {
  if (window.soundVault || !window.__TAURI__) return;

  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const getWin = () =>
    window.__TAURI__?.window?.getCurrentWindow
      ? window.__TAURI__.window.getCurrentWindow()
      : null;

  window.__IS_TAURI__ = true;

  window.soundVault = {
    getLibrary: () => invoke('library_get'),
    setTitleBarOverlay: () => Promise.resolve({ ok: true }),
    analyzeSource: (query) => invoke('source_analyze', { query }),
    prefetchSearch: (query) => invoke('search_prefetch', { query: String(query || '') }),
    getArtistPhoto: (name) => invoke('artist_get_photo', { name: name || '' }),
    getArtistTracks: (artist) =>
      invoke('artist_get_tracks', {
        name: artist?.name || '',
        browseId: artist?.browseId || ''
      }),
    startDownload: (payload) =>
      invoke('download_start', {
        items: payload?.items || [],
        playlistName: payload?.playlistName || ''
      }),
    cancelDownload: () => invoke('download_cancel'),
    createPlaylist: (data) =>
      invoke('playlist_create', {
        name: data?.name || 'Playlist',
        description: data?.description || '',
        coverPath: data?.coverPath || ''
      }),
    setPlaylistCover: (data) =>
      invoke('playlist_set_cover', {
        playlistId: data?.playlistId || '',
        coverPath: data?.coverPath || ''
      }),
    exportPlaylistCode: (playlistId) => invoke('playlist_export_code', { playlistId }),
    deletePlaylist: (playlistId) => invoke('playlist_delete', { playlistId }),
    toggleTrackInPlaylist: (data) =>
      invoke('playlist_toggle_track', {
        playlistId: data?.playlistId || '',
        trackId: data?.trackId || ''
      }),
    addStreamTrackToPlaylist: (data) =>
      invoke('playlist_add_stream_track', {
        playlistId: data?.playlistId || '',
        item: data?.item || {}
      }),
    deleteTrack: (data) =>
      invoke('track_delete', {
        trackId: data?.trackId || '',
        deleteFile: Boolean(data?.deleteFile)
      }),
    reorderPlaylistTracks: (data) =>
      invoke('playlist_reorder_tracks', {
        playlistId: data?.playlistId || '',
        fromIndex: data?.fromIndex || 0,
        toIndex: data?.toIndex || 0
      }),
    reorderLibraryTracks: (data) =>
      invoke('library_reorder_tracks', {
        fromIndex: data?.fromIndex || 0,
        toIndex: data?.toIndex || 0
      }),
    pickImageFile: (prefix) => invoke('image_pick_file', { prefix: prefix || 'img' }),
    updateProfile: (data) =>
      invoke('profile_update', {
        username: data?.username || null,
        avatarPath: data?.avatarPath || null
      }),
    publishJamEvent: (data) =>
      invoke('jam_publish', {
        roomCode: data?.roomCode || '',
        message: data?.message || {}
      }),
    getUpdaterInfo: () => invoke('updater_get_info'),
    saveUpdaterConfig: () => Promise.resolve({ ok: true }),
    checkForUpdates: () => invoke('updater_check'),
    applyUpdate: () => invoke('updater_apply'),
    restartApp: () => Promise.resolve({ ok: true }),
    pushUpdateToGithub: () => Promise.resolve({ ok: false }),
    openDownloadsFolder: () => invoke('folder_open_downloads'),
    showInExplorer: (filePath) => invoke('folder_show_in_explorer', { filePath }),
    importLocalMp3s: () => invoke('folder_import_local_mp3s'),
    resolveStreamUrl: (track, opts) =>
      invoke('stream_resolve', {
        track: track || {},
        forceRefresh: Boolean(opts?.forceRefresh)
      }),
    prefetchTrack: (videoId, title, artist) =>
      invoke('track_prefetch', {
        videoId: String(videoId || ''),
        title: String(title || ''),
        artist: String(artist || '')
      }),
    precacheTracks: (tracks) =>
      invoke('playlist_precache', {
        tracks: Array.isArray(tracks) ? tracks : []
      }),
    getRecommendations: (data) =>
      invoke('recommend_get', {
        title: data?.title || '',
        artist: data?.artist || '',
        excludeTitles: data?.excludeTitles || []
      }),
    fetchLyrics: (data) =>
      invoke('lyrics_fetch', {
        title: data?.title || '',
        artist: data?.artist || ''
      }),
    onDownloadProgress: (callback) => {
      let unlisten = null;
      listen('download:progress', (ev) => callback(ev.payload)).then((fn) => {
        unlisten = fn;
      });
      return () => {
        if (unlisten) unlisten();
      };
    },
    onMediaKey: (callback) => {
      let unlisten = null;
      listen('media-key', (ev) => callback(ev.payload)).then((fn) => {
        unlisten = fn;
      });
      return () => {
        if (unlisten) unlisten();
      };
    },
    getMobileInfo: () => invoke('mobile_get_info'),
    openExternal: (url) => invoke('shell_open_external', { url }),
    updatePresence: (data) => invoke('presence_update', { data: data || {} }),
    authGetState: () => invoke('auth_get_state'),
    authConfigure: (data) =>
      invoke('auth_configure', {
        supabaseUrl: String(data?.supabaseUrl || ''),
        supabaseAnonKey: String(data?.supabaseAnonKey || '')
      }),
    authSignup: (data) =>
      invoke('auth_signup', {
        email: String(data?.email || ''),
        password: String(data?.password || ''),
        username: String(data?.username || '')
      }),
    authLogin: (data) =>
      invoke('auth_login', {
        email: String(data?.email || ''),
        password: String(data?.password || '')
      }),
    authLogout: () => invoke('auth_logout'),
    authOAuthLogin: (provider) => invoke('auth_oauth_login', { provider: String(provider || '') }),
    authSyncPush: (data) =>
      invoke('auth_sync_push', {
        theme: data?.theme || null,
        recentJson: Array.isArray(data?.recentJson) ? data.recentJson : []
      }),
    authSyncPull: () => invoke('auth_sync_pull')
  };

  // Barra superior minimalista con arrastre y controles SVG nítidos estilo Windows 11 / Liner
  document.addEventListener('DOMContentLoaded', () => {
    const bar = document.createElement('div');
    bar.id = 'tauriTitlebarStrip';
    bar.style.cssText =
      'position:fixed;top:0;left:0;right:0;height:32px;display:flex;align-items:center;justify-content:space-between;padding:0 4px 0 14px;z-index:9999;user-select:none;background:transparent;';

    const dragZone = document.createElement('div');
    dragZone.style.cssText = 'flex:1;height:100%;display:flex;align-items:center;gap:8px;cursor:default;';
    dragZone.innerHTML =
      '<span style="font-size:11px;font-weight:700;color:rgba(255,255,255,0.34);letter-spacing:0.12em;">FLUX</span>';
    dragZone.addEventListener('mousedown', (e) => {
      if (e.buttons === 1) {
        if (e.detail === 2) getWin()?.toggleMaximize?.();
        else getWin()?.startDragging?.();
      }
    });

    const ICON_MIN =
      '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><line x1="1.2" y1="5.2" x2="8.8" y2="5.2"/></svg>';
    const ICON_MAX =
      '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.15"><rect x="1.5" y="1.5" width="7" height="7" rx="1.2"/></svg>';
    const ICON_RESTORE =
      '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.15"><rect x="1.5" y="3" width="5.5" height="5.5" rx="1"/><path d="M3.2 3V2.2A1 1 0 0 1 4.2 1.2H7.8A1 1 0 0 1 8.8 2.2V5.8A1 1 0 0 1 7.8 6.8H7"/></svg>';
    const ICON_CLOSE =
      '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"><line x1="1.8" y1="1.8" x2="8.2" y2="8.2"/><line x1="8.2" y1="1.8" x2="1.8" y2="8.2"/></svg>';

    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;align-items:center;gap:2px;height:100%;';
    const mkBtn = (svgHtml, title, hoverBg, activeBg, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', title);
      b.innerHTML = svgHtml;
      b.style.cssText =
        'width:40px;height:26px;border:none;border-radius:7px;background:transparent;color:rgba(255,255,255,0.62);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;transition:background 0.12s ease,color 0.12s ease;';
      b.onmouseenter = () => {
        b.style.background = hoverBg;
        b.style.color = '#ffffff';
      };
      b.onmouseleave = () => {
        b.style.background = 'transparent';
        b.style.color = 'rgba(255,255,255,0.62)';
      };
      b.onmousedown = () => {
        b.style.background = activeBg;
      };
      b.onmouseup = () => {
        b.style.background = hoverBg;
      };
      b.onclick = onClick;
      return b;
    };

    const btnMin = mkBtn(ICON_MIN, 'Minimizar', 'rgba(255,255,255,0.09)', 'rgba(255,255,255,0.14)', () =>
      getWin()?.minimize?.()
    );
    const btnMax = mkBtn(ICON_MAX, 'Maximizar', 'rgba(255,255,255,0.09)', 'rgba(255,255,255,0.14)', async () => {
      await getWin()?.toggleMaximize?.();
      syncMaxIcon();
    });
    const btnClose = mkBtn(ICON_CLOSE, 'Cerrar', '#e81123', '#c50f1f', () => getWin()?.close?.());

    const syncMaxIcon = async () => {
      try {
        const maxed = Boolean(await getWin()?.isMaximized?.());
        btnMax.innerHTML = maxed ? ICON_RESTORE : ICON_MAX;
        btnMax.title = maxed ? 'Restaurar' : 'Maximizar';
        document.body.classList.toggle('window-maximized', maxed);
        bar.style.top = maxed ? '6px' : '0px';
        bar.style.left = maxed ? '8px' : '0px';
        bar.style.right = maxed ? '8px' : '0px';
      } catch {}
    };
    window.addEventListener('resize', () => {
      syncMaxIcon();
    });
    syncMaxIcon();

    controls.appendChild(btnMin);
    controls.appendChild(btnMax);
    controls.appendChild(btnClose);

    bar.appendChild(dragZone);
    bar.appendChild(controls);
    document.body.appendChild(bar);
  });
})();
