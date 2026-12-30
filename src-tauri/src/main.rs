#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auth;
mod discord;
mod streaming;

use auth::CloudAuth;
use base64::Engine as _;
use discord::DiscordRpc;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use streaming::{
    analyze_spotify_url, analyze_youtube_playlist_url, get_yt_music_artist_tracks,
    search_yt_music_artist, search_yt_music_innertube, start_proxy_server, NowPlayingState,
    ProxySharedState, PROXY_PORT,
};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut, ShortcutState};

#[cfg(windows)]
use souvlaki::{MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, PlatformConfig};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const APP_VERSION: &str = "2.4.4";

enum SmtcUpdate {
    State {
        title: String,
        artist: String,
        cover_url: String,
        playing: bool,
    },
}

struct AppCtx {
    data_dir: PathBuf,
    downloads_dir: PathBuf,
    covers_dir: PathBuf,
    library_file: PathBuf,
    ytdlp_path: PathBuf,
    ffmpeg_path: PathBuf,
    proxy: Arc<ProxySharedState>,
    discord: Arc<DiscordRpc>,
    auth: Arc<CloudAuth>,
    smtc_tx: Mutex<Option<std::sync::mpsc::Sender<SmtcUpdate>>>,
    cancel_dl: Arc<AtomicBool>,
    lib_lock: Mutex<()>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
            _ => c,
        })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn extract_yt_video_id(url: &str) -> String {
    for pat in ["v=", "youtu.be/", "/shorts/"] {
        if let Some(pos) = url.find(pat) {
            let rest = &url[pos + pat.len()..];
            let id: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            if id.len() == 11 {
                return id;
            }
        }
    }
    String::new()
}

fn split_smart_title_artist(raw_title: &str, raw_artist: &str) -> (String, String) {
    let mut title = raw_title.trim().to_string();
    let mut artist = raw_artist.trim().to_string();
    let generic = artist.is_empty()
        || matches!(
            artist.to_lowercase().as_str(),
            "youtube" | "spotify" | "artista" | "unknown" | "desconocido" | "music" | "musica"
        );
    if !title.is_empty() && generic {
        for sep in [" - ", " | ", " — ", " – ", " // "] {
            if let Some((a, t)) = title.split_once(sep) {
                if !a.trim().is_empty() && !t.trim().is_empty() {
                    artist = a.trim().to_string();
                    title = t.trim().to_string();
                    break;
                }
            }
        }
    }
    if artist.is_empty() {
        artist = "SSpotify".to_string();
    }
    (title, artist)
}

fn resolve_bin_path(exe_name: &str) -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let cand1 = dir.join("bin").join(exe_name);
            if cand1.exists() {
                return cand1;
            }
            if let Some(p2) = dir.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) {
                let cand2 = p2.join("bin").join(exe_name);
                if cand2.exists() {
                    return cand2;
                }
            }
        }
    }
    let cwd_cand = PathBuf::from("bin").join(exe_name);
    if cwd_cand.exists() {
        return cwd_cand;
    }
    PathBuf::from("..").join("bin").join(exe_name)
}

impl AppCtx {
    fn load_library(&self) -> Value {
        let _ = fs::create_dir_all(&self.data_dir);
        let _ = fs::create_dir_all(&self.covers_dir);
        if let Ok(raw) = fs::read_to_string(&self.library_file) {
            if let Ok(mut v) = serde_json::from_str::<Value>(&raw) {
                if v.get("tracks").and_then(|t| t.as_array()).is_none() {
                    v["tracks"] = json!([]);
                }
                if v.get("playlists").and_then(|p| p.as_array()).is_none() {
                    v["playlists"] = json!([{
                        "id": "favs",
                        "name": "Favoritos",
                        "description": "Tus canciones favoritas",
                        "trackIds": [],
                        "createdAt": now_ms()
                    }]);
                }
                if v.get("profile").is_none() {
                    v["profile"] = json!({
                        "id": "SSP-RUST",
                        "username": std::env::var("USERNAME").unwrap_or_else(|_| "Usuario".to_string()),
                        "avatarPath": ""
                    });
                }
                if v.get("settings").is_none() {
                    v["settings"] = json!({
                        "downloadFolder": self.downloads_dir.to_string_lossy(),
                        "cacheLimitMb": 3072
                    });
                }
                return v;
            }
        }
        let default_lib = json!({
            "tracks": [],
            "playlists": [{
                "id": "favs",
                "name": "Favoritos",
                "description": "Tus canciones favoritas",
                "trackIds": [],
                "createdAt": now_ms()
            }],
            "profile": {
                "id": "SSP-RUST",
                "username": std::env::var("USERNAME").unwrap_or_else(|_| "Usuario".to_string()),
                "avatarPath": ""
            },
            "settings": {
                "downloadFolder": self.downloads_dir.to_string_lossy(),
                "cacheLimitMb": 3072
            }
        });
        self.save_library(&default_lib);
        default_lib
    }

    fn save_library(&self, lib: &Value) {
        let _ = fs::create_dir_all(&self.data_dir);
        if let Ok(s) = serde_json::to_string_pretty(lib) {
            let _ = fs::write(&self.library_file, s);
        }
    }
}

#[tauri::command]
fn library_get(ctx: State<Arc<AppCtx>>) -> Value {
    let _g = ctx.lib_lock.lock();
    ctx.load_library()
}

#[tauri::command]
fn playlist_create(
    ctx: State<Arc<AppCtx>>,
    name: String,
    description: Option<String>,
    cover_path: Option<String>,
) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    let new_pl = json!({
        "id": format!("pl_{}", now_ms()),
        "name": name.trim(),
        "description": description.unwrap_or_default().trim(),
        "coverPath": cover_path.unwrap_or_default(),
        "trackIds": [],
        "createdAt": now_ms()
    });
    if let Some(arr) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
        arr.push(new_pl);
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn playlist_delete(ctx: State<Arc<AppCtx>>, playlist_id: String) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if let Some(arr) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
        arr.retain(|p| p.get("id").and_then(|v| v.as_str()) != Some(playlist_id.as_str()));
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn playlist_set_cover(
    ctx: State<Arc<AppCtx>>,
    playlist_id: String,
    cover_path: String,
) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if let Some(arr) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
        for pl in arr.iter_mut() {
            if pl.get("id").and_then(|v| v.as_str()) == Some(playlist_id.as_str()) {
                pl["coverPath"] = json!(cover_path);
            }
        }
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn playlist_toggle_track(
    ctx: State<Arc<AppCtx>>,
    playlist_id: String,
    track_id: String,
) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if let Some(arr) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
        for pl in arr.iter_mut() {
            if pl.get("id").and_then(|v| v.as_str()) == Some(playlist_id.as_str()) {
                if let Some(ids) = pl.get_mut("trackIds").and_then(|t| t.as_array_mut()) {
                    if let Some(pos) = ids
                        .iter()
                        .position(|v| v.as_str() == Some(track_id.as_str()))
                    {
                        ids.remove(pos);
                    } else {
                        ids.push(json!(track_id));
                    }
                }
            }
        }
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn playlist_add_stream_track(
    ctx: State<Arc<AppCtx>>,
    playlist_id: String,
    item: Value,
) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();

    let title = item
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Canción")
        .to_string();
    let artist = item
        .get("artist")
        .and_then(|v| v.as_str())
        .unwrap_or("YouTube Music")
        .to_string();
    let url = item
        .get("url")
        .or_else(|| item.get("sourceUrl"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let vid = item
        .get("videoId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| extract_yt_video_id(&url));
    let thumb = item
        .get("thumbnail")
        .or_else(|| item.get("thumbnailUrl"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            if !vid.is_empty() {
                format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid)
            } else {
                String::new()
            }
        });
    let duration = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);

    let existing_id = lib
        .get("tracks")
        .and_then(|t| t.as_array())
        .and_then(|tracks| {
            tracks.iter().find(|t| {
                let tv = t.get("videoId").and_then(|v| v.as_str()).unwrap_or("");
                let tt = t.get("title").and_then(|v| v.as_str()).unwrap_or("");
                (!vid.is_empty() && tv == vid) || tt.eq_ignore_ascii_case(&title)
            })
        })
        .and_then(|t| t.get("id").and_then(|v| v.as_str()))
        .map(|s| s.to_string());

    let track_id = if let Some(eid) = existing_id {
        eid
    } else {
        let tid = format!("trk_stm_{}", now_ms());
        let rec = json!({
            "id": tid,
            "videoId": vid,
            "title": title,
            "artist": artist,
            "duration": duration,
            "filePath": "",
            "storageMode": "stream",
            "sourceUrl": if !url.is_empty() { url } else if !vid.is_empty() { format!("https://www.youtube.com/watch?v={}", vid) } else { String::new() },
            "searchQuery": format!("{} - {} audio", artist, title),
            "coverPath": thumb,
            "thumbnailUrl": thumb,
            "addedAt": now_ms()
        });
        if let Some(arr) = lib.get_mut("tracks").and_then(|t| t.as_array_mut()) {
            arr.insert(0, rec);
        }
        tid
    };

    if let Some(pls) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
        for pl in pls.iter_mut() {
            if pl.get("id").and_then(|v| v.as_str()) == Some(playlist_id.as_str()) {
                if let Some(ids) = pl.get_mut("trackIds").and_then(|t| t.as_array_mut()) {
                    if !ids.iter().any(|v| v.as_str() == Some(track_id.as_str())) {
                        ids.push(json!(track_id));
                    }
                }
            }
        }
    }

    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn playlist_reorder_tracks(
    ctx: State<Arc<AppCtx>>,
    playlist_id: String,
    from_index: usize,
    to_index: usize,
) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if let Some(pls) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
        for pl in pls.iter_mut() {
            if pl.get("id").and_then(|v| v.as_str()) == Some(playlist_id.as_str()) {
                if let Some(ids) = pl.get_mut("trackIds").and_then(|t| t.as_array_mut()) {
                    if from_index < ids.len() && to_index < ids.len() {
                        let moved = ids.remove(from_index);
                        ids.insert(to_index, moved);
                    }
                }
            }
        }
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn library_reorder_tracks(
    ctx: State<Arc<AppCtx>>,
    from_index: usize,
    to_index: usize,
) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if let Some(tracks) = lib.get_mut("tracks").and_then(|t| t.as_array_mut()) {
        if from_index < tracks.len() && to_index < tracks.len() {
            let moved = tracks.remove(from_index);
            tracks.insert(to_index, moved);
        }
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn playlist_export_code(ctx: State<Arc<AppCtx>>, playlist_id: String) -> Value {
    let _g = ctx.lib_lock.lock();
    let lib = ctx.load_library();
    let pl = match lib
        .get("playlists")
        .and_then(|p| p.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(playlist_id.as_str()))
        }) {
        Some(p) => p,
        None => return json!({ "ok": false, "error": "Playlist no encontrada" }),
    };

    let empty = vec![];
    let tracks = lib
        .get("tracks")
        .and_then(|t| t.as_array())
        .unwrap_or(&empty);
    let mut track_map = HashMap::new();
    for t in tracks {
        if let Some(id) = t.get("id").and_then(|v| v.as_str()) {
            track_map.insert(id, t);
        }
    }

    let mut items = Vec::new();
    if let Some(ids) = pl.get("trackIds").and_then(|v| v.as_array()) {
        for idv in ids {
            if let Some(id) = idv.as_str() {
                if let Some(t) = track_map.get(id) {
                    items.push(json!({
                        "t": t.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                        "a": t.get("artist").and_then(|v| v.as_str()).unwrap_or(""),
                        "d": t.get("duration").and_then(|v| v.as_u64()).unwrap_or(0),
                        "i": t.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or("")
                    }));
                }
            }
        }
    }

    let pl_name = pl.get("name").and_then(|v| v.as_str()).unwrap_or("Playlist");
    let by = lib
        .pointer("/profile/username")
        .and_then(|v| v.as_str())
        .unwrap_or("Usuario");
    let payload = json!({ "name": pl_name, "by": by, "tracks": items });
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    let _ = enc.write_all(payload.to_string().as_bytes());
    let compressed = enc.finish().unwrap_or_default();
    let code = format!(
        "SSP-PL:{}",
        base64::engine::general_purpose::STANDARD.encode(compressed)
    );
    json!({ "ok": true, "code": code, "playlistName": pl_name })
}

#[tauri::command]
fn track_delete(ctx: State<Arc<AppCtx>>, track_id: String, delete_file: bool) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if delete_file {
        if let Some(tracks) = lib.get("tracks").and_then(|t| t.as_array()) {
            if let Some(trk) = tracks
                .iter()
                .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(track_id.as_str()))
            {
                if let Some(fp) = trk.get("filePath").and_then(|v| v.as_str()) {
                    if !fp.is_empty() {
                        let _ = fs::remove_file(fp);
                    }
                }
            }
        }
    }
    if let Some(tracks) = lib.get_mut("tracks").and_then(|t| t.as_array_mut()) {
        tracks.retain(|t| t.get("id").and_then(|v| v.as_str()) != Some(track_id.as_str()));
    }
    if let Some(pls) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
        for pl in pls.iter_mut() {
            if let Some(ids) = pl.get_mut("trackIds").and_then(|t| t.as_array_mut()) {
                ids.retain(|id| id.as_str() != Some(track_id.as_str()));
            }
        }
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
fn profile_update(
    ctx: State<Arc<AppCtx>>,
    username: Option<String>,
    avatar_path: Option<String>,
) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if let Some(u) = username {
        if !u.trim().is_empty() {
            lib["profile"]["username"] = json!(u.trim());
        }
    }
    if let Some(a) = avatar_path {
        lib["profile"]["avatarPath"] = json!(a);
    }
    ctx.save_library(&lib);
    lib
}

#[tauri::command]
async fn source_analyze(ctx: State<'_, Arc<AppCtx>>, query: String) -> Result<Value, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(json!({ "ok": false, "error": "Búsqueda vacía" }));
    }

    if let Some(b64) = trimmed.strip_prefix("SSP-PL:") {
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
            let mut dec = GzDecoder::new(&bytes[..]);
            let mut raw = String::new();
            if dec.read_to_string(&mut raw).is_ok() {
                if let Ok(p) = serde_json::from_str::<Value>(&raw) {
                    let name = p
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Playlist Compartida");
                    let items: Vec<Value> = p
                        .get("tracks")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .map(|t| {
                                    let tt = t.get("t").and_then(|v| v.as_str()).unwrap_or("Canción");
                                    let aa = t.get("a").and_then(|v| v.as_str()).unwrap_or("Artista");
                                    json!({
                                        "title": tt,
                                        "artist": aa,
                                        "duration": t.get("d").and_then(|v| v.as_u64()).unwrap_or(0),
                                        "thumbnail": t.get("i").and_then(|v| v.as_str()).unwrap_or(""),
                                        "searchQuery": format!("{} - {} audio", aa, tt)
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    return Ok(json!({
                        "ok": true,
                        "data": {
                            "sourceType": "shared-playlist",
                            "collectionTitle": name,
                            "targetPlaylistCleanName": name,
                            "items": items
                        }
                    }));
                }
            }
        }
        return Ok(json!({ "ok": false, "error": "Código SSP-PL inválido" }));
    }

    let lower = trimmed.to_lowercase();
    if lower.contains("open.spotify.com/") {
        if let Some((src_type, col_title, items)) =
            analyze_spotify_url(&ctx.proxy.http, trimmed).await
        {
            return Ok(json!({
                "ok": true,
                "data": {
                    "sourceType": src_type,
                    "collectionTitle": col_title,
                    "targetPlaylistCleanName": col_title,
                    "items": items
                }
            }));
        }
        return Ok(json!({ "ok": false, "error": "No se pudo leer ese enlace de Spotify (verifica que la playlist sea pública)" }));
    }

    if (lower.contains("youtube.com/") || lower.contains("youtu.be/")) && lower.contains("list=") {
        if let Some((col_title, items)) =
            analyze_youtube_playlist_url(&ctx.proxy.http, &ctx.ytdlp_path, trimmed).await
        {
            for item in items.iter().take(2) {
                if let Some(vid) = item.get("videoId").and_then(|v| v.as_str()) {
                    ctx.proxy.prefetch_stream_url(vid.to_string());
                }
            }
            return Ok(json!({
                "ok": true,
                "data": {
                    "sourceType": "youtube-playlist",
                    "collectionTitle": col_title,
                    "targetPlaylistCleanName": col_title,
                    "items": items
                }
            }));
        }
    }

    let (items, artist_match) = tokio::join!(
        search_yt_music_innertube(&ctx.proxy.http, trimmed, 15),
        search_yt_music_artist(&ctx.proxy.http, trimmed)
    );
    // Pre-resolver en segundo plano todos los resultados (15) + Head-Chunk 256KB (6 primeros) + caché completa (3 primeros)
    for item in items.iter().take(15) {
        if let Some(vid) = item.get("videoId").and_then(|v| v.as_str()) {
            ctx.proxy.prefetch_stream_url(vid.to_string());
        }
    }
    for item in items.iter().take(6) {
        if let Some(vid) = item.get("videoId").and_then(|v| v.as_str()) {
            ctx.proxy.prefetch_head_chunk(vid.to_string());
        }
    }
    for item in items.iter().take(3) {
        if let Some(vid) = item.get("videoId").and_then(|v| v.as_str()) {
            let p_clone = Arc::clone(&ctx.proxy);
            let v_str = vid.to_string();
            let t_str = item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let a_str = item.get("artist").and_then(|v| v.as_str()).unwrap_or("").to_string();
            tokio::spawn(async move {
                p_clone.precache_track_to_disk(v_str, t_str, a_str).await;
            });
        }
    }
    Ok(json!({
        "ok": true,
        "data": {
            "sourceType": "search",
            "collectionTitle": format!("Resultados para \"{}\"", trimmed),
            "artist": artist_match,
            "items": items
        }
    }))
}

#[tauri::command]
async fn artist_get_photo(
    ctx: State<'_, Arc<AppCtx>>,
    name: String,
) -> Result<Value, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Ok(json!({ "ok": false, "thumbnail": "" }));
    }
    if let Some(artist) = search_yt_music_artist(&ctx.proxy.http, trimmed).await {
        if let Some(t) = artist.get("thumbnail").and_then(|v| v.as_str()) {
            if !t.is_empty() {
                return Ok(json!({ "ok": true, "thumbnail": t }));
            }
        }
    }
    let tracks = search_yt_music_innertube(&ctx.proxy.http, trimmed, 1).await;
    if let Some(t) = tracks
        .first()
        .and_then(|x| x.get("thumbnail"))
        .and_then(|v| v.as_str())
    {
        if !t.is_empty() {
            return Ok(json!({ "ok": true, "thumbnail": t }));
        }
    }
    Ok(json!({ "ok": false, "thumbnail": "" }))
}

#[tauri::command]
async fn artist_get_tracks(
    ctx: State<'_, Arc<AppCtx>>,
    name: String,
    browse_id: Option<String>,
) -> Result<Value, String> {
    let bid = browse_id.unwrap_or_default();
    let items = get_yt_music_artist_tracks(&ctx.proxy.http, &name, &bid, 40).await;
    for item in items.iter().take(6) {
        if let Some(vid) = item.get("videoId").and_then(|v| v.as_str()) {
            ctx.proxy.prefetch_stream_url(vid.to_string());
        }
    }
    Ok(json!({
        "ok": true,
        "data": {
            "sourceType": "artist-playlist",
            "collectionTitle": format!("Lo mejor de {}", name),
            "targetPlaylistCleanName": name,
            "items": items
        }
    }))
}

#[tauri::command]
async fn stream_resolve(
    ctx: State<'_, Arc<AppCtx>>,
    track: Value,
    force_refresh: Option<bool>,
) -> Result<Value, String> {
    if let Some(fp) = track.get("filePath").and_then(|v| v.as_str()) {
        if !fp.is_empty() && Path::new(fp).exists() {
            let local_url = format!(
                "http://127.0.0.1:{}/local-file?path={}",
                PROXY_PORT,
                urlencoding::encode(fp)
            );
            return Ok(json!({ "ok": true, "streamUrl": local_url, "cached": true }));
        }
    }

    let mut vid = track
        .get("videoId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if vid.is_empty() {
        let src = track
            .get("sourceUrl")
            .or_else(|| track.get("url"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        vid = extract_yt_video_id(src);
    }
    if vid.is_empty() {
        let q = format!(
            "{} {}",
            track.get("artist").and_then(|v| v.as_str()).unwrap_or(""),
            track.get("title").and_then(|v| v.as_str()).unwrap_or("")
        );
        let found = search_yt_music_innertube(&ctx.proxy.http, &q, 1).await;
        if let Some(first_item) = found.first() {
            if let Some(first_vid) = first_item.get("videoId").and_then(|v| v.as_str()) {
                vid = first_vid.to_string();
                let tr_id = track.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !tr_id.is_empty() {
                    let real_thumb = first_item
                        .get("thumbnail")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let _g = ctx.lib_lock.lock();
                    let mut lib = ctx.load_library();
                    let mut changed = false;
                    if let Some(arr) = lib.get_mut("tracks").and_then(|v| v.as_array_mut()) {
                        for item in arr.iter_mut() {
                            if item.get("id").and_then(|v| v.as_str()) == Some(tr_id.as_str()) {
                                item["videoId"] = json!(vid);
                                if !real_thumb.is_empty() {
                                    item["thumbnailUrl"] = json!(real_thumb);
                                }
                                changed = true;
                                break;
                            }
                        }
                    }
                    if changed {
                        ctx.save_library(&lib);
                    }
                }
            }
        }
    }
    if vid.is_empty() {
        return Ok(json!({ "ok": false, "error": "No se encontró el audio en YouTube Music" }));
    }

    let cached = ctx.proxy.get_cached_file(&vid).is_some();
    if !cached {
        ctx.proxy.prefetch_stream_url(vid.clone());
    }
    let title = track.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let artist = track.get("artist").and_then(|v| v.as_str()).unwrap_or("");
    let refresh_qs = if force_refresh.unwrap_or(false) {
        "&refresh=1"
    } else {
        ""
    };
    let stream_url = format!(
        "http://127.0.0.1:{}/stream-proxy/{}?title={}&artist={}{}",
        PROXY_PORT,
        urlencoding::encode(&vid),
        urlencoding::encode(title),
        urlencoding::encode(artist),
        refresh_qs
    );

    Ok(json!({
        "ok": true,
        "videoId": vid,
        "streamUrl": stream_url,
        "cached": cached
    }))
}

#[tauri::command]
async fn search_prefetch(
    ctx: State<'_, Arc<AppCtx>>,
    query: String,
) -> Result<(), String> {
    let q = query.trim().to_string();
    if q.len() < 4 || q.starts_with("http") {
        return Ok(());
    }
    let p_clone = Arc::clone(&ctx.proxy);
    tokio::spawn(async move {
        let items = search_yt_music_innertube(&p_clone.http, &q, 5).await;
        for item in items.iter().take(3) {
            if let Some(vid) = item.get("videoId").and_then(|v| v.as_str()) {
                p_clone.prefetch_head_chunk(vid.to_string());
            }
        }
    });
    Ok(())
}

#[tauri::command]
async fn track_prefetch(
    ctx: State<'_, Arc<AppCtx>>,
    video_id: String,
    title: Option<String>,
    artist: Option<String>,
) -> Result<(), String> {
    let vid = video_id.trim().to_string();
    if !vid.is_empty() {
        ctx.proxy.prefetch_head_chunk(vid.clone());
        let p_clone = Arc::clone(&ctx.proxy);
        let t_str = title.unwrap_or_default();
        let a_str = artist.unwrap_or_default();
        tokio::spawn(async move {
            p_clone.precache_track_to_disk(vid, t_str, a_str).await;
        });
    }
    Ok(())
}

#[tauri::command]
async fn playlist_precache(
    ctx: State<'_, Arc<AppCtx>>,
    tracks: Vec<Value>,
) -> Result<Value, String> {
    let ctx_arc = Arc::clone(&*ctx);
    let list: Vec<Value> = tracks.into_iter().take(250).collect();
    tauri::async_runtime::spawn(async move {
        for tr in list {
            // Saltar si ya tiene archivo offline local
            if let Some(fp) = tr.get("filePath").and_then(|v| v.as_str()) {
                if !fp.is_empty() && Path::new(fp).exists() {
                    continue;
                }
            }
            let title = tr.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let artist = tr.get("artist").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let tr_id = tr.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let mut vid = tr
                .get("videoId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if vid.is_empty() {
                let src = tr
                    .get("sourceUrl")
                    .or_else(|| tr.get("url"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                vid = extract_yt_video_id(src);
            }
            if vid.is_empty() && !title.is_empty() {
                let q = format!("{} {}", artist, title);
                let found = search_yt_music_innertube(&ctx_arc.proxy.http, &q, 1).await;
                if let Some(first_item) = found.first() {
                    if let Some(fvid) = first_item.get("videoId").and_then(|v| v.as_str()) {
                        vid = fvid.to_string();
                        let real_thumb = first_item
                            .get("thumbnail")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        // Guardar el videoId y portada real en library.json para no buscarlo nunca más
                        if !tr_id.is_empty() {
                            let _g = ctx_arc.lib_lock.lock();
                            let mut lib = ctx_arc.load_library();
                            let mut changed = false;
                            if let Some(arr) = lib.get_mut("tracks").and_then(|v| v.as_array_mut()) {
                                for item in arr.iter_mut() {
                                    if item.get("id").and_then(|v| v.as_str()) == Some(tr_id.as_str()) {
                                        item["videoId"] = json!(vid);
                                        if !real_thumb.is_empty() {
                                            item["thumbnailUrl"] = json!(real_thumb);
                                        }
                                        changed = true;
                                        break;
                                    }
                                }
                            }
                            if changed {
                                ctx_arc.save_library(&lib);
                            }
                        }
                    }
                }
            }
            if !vid.is_empty() {
                ctx_arc.proxy.precache_track_to_disk(vid, title, artist).await;
                // Pausa corta para no competir con la reproducción activa ni saturar red
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        }
    });
    Ok(json!({ "ok": true }))
}

#[tauri::command]
async fn download_start(
    app: AppHandle,
    ctx: State<'_, Arc<AppCtx>>,
    items: Vec<Value>,
    playlist_name: Option<String>,
) -> Result<Value, String> {
    ctx.cancel_dl.store(false, Ordering::SeqCst);
    let _ = fs::create_dir_all(&ctx.downloads_dir);
    let _ = fs::create_dir_all(&ctx.covers_dir);

    let total = items.len();
    let mut downloaded_count = 0usize;
    let mut errors: Vec<Value> = Vec::new();
    let pl_target = playlist_name.unwrap_or_default().trim().to_string();

    for (idx, item) in items.iter().enumerate() {
        if ctx.cancel_dl.load(Ordering::SeqCst) {
            break;
        }
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Canción")
            .to_string();
        let artist = item
            .get("artist")
            .and_then(|v| v.as_str())
            .unwrap_or("Artista")
            .to_string();
        let url = item
            .get("url")
            .or_else(|| item.get("sourceUrl"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let vid = item
            .get("videoId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| extract_yt_video_id(&url));
        let duration = item.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
        let thumb_url = item
            .get("thumbnail")
            .or_else(|| item.get("thumbnailUrl"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                if !vid.is_empty() {
                    format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid)
                } else {
                    String::new()
                }
            });

        let _ = app.emit(
            "download:progress",
            json!({
                "type": "item-start",
                "index": idx + 1,
                "total": total,
                "title": title,
                "artist": artist,
                "percent": 0
            }),
        );

        let clean_name = sanitize_filename(&if !artist.is_empty()
            && !title.to_lowercase().contains(&artist.to_lowercase())
        {
            format!("{} - {}", artist, title)
        } else {
            title.clone()
        });
        let final_mp3 = ctx.downloads_dir.join(format!("{}.mp3", clean_name));
        let template = ctx.downloads_dir.join(format!("{}.%(ext)s", clean_name));
        let target_src = if !url.is_empty() {
            url.clone()
        } else if !vid.is_empty() {
            format!("https://www.youtube.com/watch?v={}", vid)
        } else {
            format!("ytsearch1:{} - {}", artist, title)
        };

        let ytdlp = ctx.ytdlp_path.clone();
        let ffmpeg = ctx.ffmpeg_path.clone();
        let app_clone = app.clone();
        let t_clone = title.clone();
        let a_clone = artist.clone();
        let tmpl_str = template.to_string_lossy().to_string();
        let cancel_flag = Arc::clone(&ctx.cancel_dl);

        let dl_ok = tokio::task::spawn_blocking(move || {
            let mut cmd = Command::new(&ytdlp);
            cmd.args([
                "-x",
                "--audio-format",
                "mp3",
                "--audio-quality",
                "0",
                "--no-playlist",
                "--no-check-certificates",
                "--newline",
                "--socket-timeout",
                "15",
                "--retries",
                "3",
                "--fragment-retries",
                "3",
                "--retry-sleep",
                "2",
                "--ffmpeg-location",
                &ffmpeg.to_string_lossy(),
                "--postprocessor-args",
                "ffmpeg:-af loudnorm=I=-16:TP=-1.5:LRA=11",
                "-o",
                &tmpl_str,
                &target_src,
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(_) => return false,
            };
            if let Some(stdout) = child.stdout.take() {
                let reader = BufReader::new(stdout);
                for line in reader.lines().map_while(Result::ok) {
                    if cancel_flag.load(Ordering::SeqCst) {
                        let _ = child.kill();
                        return false;
                    }
                    if let Some(p_idx) = line.find('%') {
                        let prefix = &line[..p_idx];
                        if let Some(num_str) = prefix.split_whitespace().last() {
                            if let Ok(pct) = num_str.parse::<f64>() {
                                let _ = app_clone.emit(
                                    "download:progress",
                                    json!({
                                        "type": "item-progress",
                                        "index": idx + 1,
                                        "total": total,
                                        "title": t_clone,
                                        "artist": a_clone,
                                        "percent": (pct as u32).min(95)
                                    }),
                                );
                            }
                        }
                    }
                }
            }
            child.wait().map(|s| s.success()).unwrap_or(false)
        })
        .await
        .unwrap_or(false);

        if dl_ok && final_mp3.exists() {
            let track_id = format!("trk_{}_{}", now_ms(), idx);
            let mut local_cover = String::new();
            if !thumb_url.is_empty() {
                if let Ok(resp) = ctx.proxy.http.get(&thumb_url).send().await {
                    if let Ok(bytes) = resp.bytes().await {
                        let cp = ctx.covers_dir.join(format!("{}.jpg", track_id));
                        if fs::write(&cp, &bytes).is_ok() {
                            local_cover = cp.to_string_lossy().to_string();
                        }
                    }
                }
            }

            {
                let _g = ctx.lib_lock.lock();
                let mut lib = ctx.load_library();
                let rec = json!({
                    "id": track_id,
                    "videoId": vid,
                    "title": title,
                    "artist": artist,
                    "duration": duration,
                    "filePath": final_mp3.to_string_lossy(),
                    "storageMode": "local",
                    "sourceUrl": if !url.is_empty() { url } else if !vid.is_empty() { format!("https://www.youtube.com/watch?v={}", vid) } else { String::new() },
                    "searchQuery": format!("{} - {} audio", artist, title),
                    "coverPath": if !local_cover.is_empty() { local_cover } else { thumb_url.clone() },
                    "thumbnailUrl": thumb_url,
                    "addedAt": now_ms()
                });
                let fp_str = final_mp3.to_string_lossy().to_string();
                let mut effective_track_id = track_id.clone();
                if let Some(tracks) = lib.get_mut("tracks").and_then(|t| t.as_array_mut()) {
                    if let Some(pos) = tracks.iter().position(|t| {
                        let same_vid = !vid.is_empty()
                            && t.get("videoId")
                                .and_then(|v| v.as_str())
                                .map(|s| s == vid)
                                .unwrap_or(false);
                        let same_fp = t
                            .get("filePath")
                            .and_then(|v| v.as_str())
                            .map(|s| !s.is_empty() && s.eq_ignore_ascii_case(&fp_str))
                            .unwrap_or(false);
                        same_vid || same_fp
                    }) {
                        if let Some(old_id) = tracks[pos].get("id").and_then(|v| v.as_str()) {
                            if !old_id.is_empty() {
                                effective_track_id = old_id.to_string();
                            }
                        }
                        let mut updated_rec = rec;
                        updated_rec["id"] = json!(effective_track_id);
                        tracks[pos] = updated_rec;
                    } else {
                        tracks.insert(0, rec);
                    }
                }
                if !pl_target.is_empty() {
                    if let Some(pls) = lib.get_mut("playlists").and_then(|p| p.as_array_mut()) {
                        let mut found = false;
                        for pl in pls.iter_mut() {
                            if pl
                                .get("name")
                                .and_then(|v| v.as_str())
                                .map(|s| s.eq_ignore_ascii_case(&pl_target))
                                .unwrap_or(false)
                            {
                                found = true;
                                if let Some(ids) = pl.get_mut("trackIds").and_then(|v| v.as_array_mut())
                                {
                                    if !ids.iter().any(|x| x.as_str() == Some(effective_track_id.as_str())) {
                                        ids.push(json!(effective_track_id));
                                    }
                                }
                            }
                        }
                        if !found {
                            pls.push(json!({
                                "id": format!("pl_{}", now_ms()),
                                "name": pl_target,
                                "description": "",
                                "trackIds": [track_id],
                                "createdAt": now_ms()
                            }));
                        }
                    }
                }
                ctx.save_library(&lib);
            }
            downloaded_count += 1;
            let _ = app.emit(
                "download:progress",
                json!({ "type": "item-complete", "index": idx + 1, "total": total }),
            );
        } else {
            errors.push(json!({ "title": title, "error": "Error al descargar MP3" }));
        }
    }

    let _ = app.emit(
        "download:progress",
        json!({ "type": "queue-finished", "downloadedCount": downloaded_count, "errorCount": errors.len() }),
    );
    let lib = {
        let _g = ctx.lib_lock.lock();
        ctx.load_library()
    };
    Ok(json!({
        "ok": true,
        "downloadedCount": downloaded_count,
        "errors": errors,
        "library": lib
    }))
}

#[tauri::command]
fn download_cancel(ctx: State<Arc<AppCtx>>) -> Value {
    ctx.cancel_dl.store(true, Ordering::SeqCst);
    json!({ "ok": true })
}

#[tauri::command]
async fn recommend_get(
    ctx: State<'_, Arc<AppCtx>>,
    title: Option<String>,
    artist: Option<String>,
    exclude_titles: Option<Vec<String>>,
) -> Result<Value, String> {
    let q = format!(
        "{} {} mix",
        artist.unwrap_or_default(),
        title.unwrap_or_default()
    );
    let found = search_yt_music_innertube(&ctx.proxy.http, &q, 14).await;
    let skip: HashSet<String> = exclude_titles
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.to_lowercase())
        .collect();
    let items: Vec<Value> = found
        .into_iter()
        .filter(|x| {
            let t = x
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            !skip.contains(&t)
        })
        .map(|mut x| {
            let vid = x
                .get("videoId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            x["id"] = json!(format!("rec-{}", vid));
            x["sourceUrl"] = json!(format!("https://www.youtube.com/watch?v={}", vid));
            x["thumbnailUrl"] = x.get("thumbnail").cloned().unwrap_or(json!(""));
            x["isRecommended"] = json!(true);
            x
        })
        .collect();
    Ok(json!({ "ok": true, "items": items }))
}

#[tauri::command]
async fn lyrics_fetch(
    ctx: State<'_, Arc<AppCtx>>,
    title: String,
    artist: Option<String>,
) -> Result<Value, String> {
    let art = artist.unwrap_or_default();
    let url = format!(
        "https://lrclib.net/api/search?q={}",
        urlencoding::encode(&format!("{} {}", art, title).trim())
    );
    if let Ok(resp) = ctx
        .proxy
        .http
        .get(&url)
        .header("User-Agent", "SSpotify/1.6.5")
        .send()
        .await
    {
        if let Ok(list) = resp.json::<Vec<Value>>().await {
            if let Some(best) = list.into_iter().find(|x| {
                x.get("syncedLyrics")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
                    || x.get("plainLyrics")
                        .and_then(|v| v.as_str())
                        .map(|s| !s.is_empty())
                        .unwrap_or(false)
            }) {
                return Ok(json!({
                    "ok": true,
                    "syncedLyrics": best.get("syncedLyrics").and_then(|v| v.as_str()).unwrap_or(""),
                    "plainLyrics": best.get("plainLyrics").and_then(|v| v.as_str()).unwrap_or(""),
                    "trackName": best.get("trackName").and_then(|v| v.as_str()).unwrap_or(&title),
                    "artistName": best.get("artistName").and_then(|v| v.as_str()).unwrap_or(&art),
                    "source": "LRCLIB"
                }));
            }
        }
    }
    Ok(json!({ "ok": false, "error": "No se encontró la letra de esta canción" }))
}

#[tauri::command]
fn presence_update(app: AppHandle, ctx: State<Arc<AppCtx>>, data: Value) -> Value {
    let raw_title = data.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let raw_artist = data.get("artist").and_then(|v| v.as_str()).unwrap_or("");
    let (title, artist) = split_smart_title_artist(raw_title, raw_artist);
    let playing = data.get("playing").and_then(|v| v.as_bool()).unwrap_or(false) && !title.is_empty();
    let cur = data.get("currentTime").and_then(|v| v.as_u64()).unwrap_or(0);
    let dur = data.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
    let track_id = data.get("trackId").and_then(|v| v.as_str()).unwrap_or("");
    let mut cover = data.get("coverUrl").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if cover.is_empty() {
        let vid = extract_yt_video_id(data.get("sourceUrl").and_then(|v| v.as_str()).unwrap_or(""));
        if !vid.is_empty() {
            cover = format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid);
        }
    }

    let display = if title.is_empty() {
        String::new()
    } else if title.to_lowercase().contains(&artist.to_lowercase()) {
        title.clone()
    } else {
        format!("{} - {}", title, artist)
    };

    if let Some(win) = app.get_webview_window("main") {
        let wt = if display.is_empty() {
            "SSpotify".to_string()
        } else if playing {
            format!("{} • SSpotify", display)
        } else {
            format!("⏸ {} • SSpotify", display)
        };
        let _ = win.set_title(&wt);
    }

    if let Ok(mut np) = ctx.proxy.now_playing.lock() {
        *np = NowPlayingState {
            app: "Flux".to_string(),
            version: APP_VERSION.to_string(),
            playing,
            status: if title.is_empty() {
                "idle"
            } else if playing {
                "playing"
            } else {
                "paused"
            }
            .to_string(),
            track_id: track_id.to_string(),
            title: title.clone(),
            artist: artist.clone(),
            display,
            current_time: cur,
            duration: dur,
            cover_url: cover.clone(),
            progress_percent: if dur > 0 {
                ((cur as f64 / dur as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            },
        };
    }

    if let Ok(guard) = ctx.smtc_tx.lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(SmtcUpdate::State {
                title: title.clone(),
                artist: artist.clone(),
                cover_url: cover.clone(),
                playing,
            });
        }
    }

    let rpc = ctx.discord.clone();
    let tid = track_id.to_string();
    std::thread::spawn(move || {
        rpc.update_activity(&tid, &title, &artist, playing, cur, dur, &cover);
    });

    json!({ "ok": true })
}

#[tauri::command]
fn shell_open_external(url: String) -> Value {
    if url.starts_with("http://") || url.starts_with("https://") {
        #[cfg(windows)]
        {
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", "start", "", &url]);
            cmd.creation_flags(0x08000000);
            let _ = cmd.spawn();
        }
        return json!({ "ok": true });
    }
    json!({ "ok": false })
}

#[tauri::command]
fn folder_open_downloads(ctx: State<Arc<AppCtx>>) -> Value {
    let _ = fs::create_dir_all(&ctx.downloads_dir);
    #[cfg(windows)]
    {
        let _ = Command::new("explorer").arg(&ctx.downloads_dir).spawn();
    }
    json!({ "ok": true })
}

#[tauri::command]
fn folder_show_in_explorer(file_path: String) -> Value {
    #[cfg(windows)]
    {
        let _ = Command::new("explorer")
            .args(["/select,", &file_path])
            .spawn();
    }
    json!({ "ok": true })
}

#[tauri::command]
fn image_pick_file(ctx: State<Arc<AppCtx>>, prefix: Option<String>) -> Value {
    if let Some(src) = rfd::FileDialog::new()
        .add_filter("Imágenes", &["jpg", "jpeg", "png", "webp", "gif"])
        .pick_file()
    {
        let _ = fs::create_dir_all(&ctx.covers_dir);
        let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("jpg");
        let dest = ctx
            .covers_dir
            .join(format!("{}_{}.{}", prefix.unwrap_or_else(|| "img".into()), now_ms(), ext));
        if fs::copy(&src, &dest).is_ok() {
            return json!({ "ok": true, "filePath": dest.to_string_lossy() });
        }
    }
    json!({ "ok": false })
}

#[tauri::command]
fn folder_import_local_mp3s(ctx: State<Arc<AppCtx>>) -> Value {
    let _g = ctx.lib_lock.lock();
    let mut lib = ctx.load_library();
    if let Some(files) = rfd::FileDialog::new()
        .add_filter("Audio", &["mp3", "wav", "flac", "m4a", "ogg", "webm"])
        .pick_files()
    {
        if let Some(tracks) = lib.get_mut("tracks").and_then(|t| t.as_array_mut()) {
            for fp in files {
                let fp_str = fp.to_string_lossy().to_string();
                if !tracks
                    .iter()
                    .any(|t| t.get("filePath").and_then(|v| v.as_str()) == Some(fp_str.as_str()))
                {
                    let stem = fp.file_stem().and_then(|s| s.to_str()).unwrap_or("Audio");
                    let (title, artist) = split_smart_title_artist(stem, "");
                    tracks.insert(
                        0,
                        json!({
                            "id": format!("trk_loc_{}", now_ms()),
                            "title": title,
                            "artist": artist,
                            "duration": 0,
                            "filePath": fp_str,
                            "storageMode": "local",
                            "coverPath": "",
                            "addedAt": now_ms()
                        }),
                    );
                }
            }
        }
        ctx.save_library(&lib);
    }
    lib
}

fn parse_semver_tuple(v: &str) -> (u32, u32, u32) {
    let clean = v.trim().trim_start_matches(['v', 'V']);
    let mut parts = clean.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

#[tauri::command]
fn updater_get_info() -> Value {
    json!({
        "version": APP_VERSION,
        "localVersion": APP_VERSION,
        "githubRepo": "iansitooas/SSpotify",
        "githubBranch": "main"
    })
}

async fn find_latest_pc_release(http: &reqwest::Client) -> Option<(String, String)> {
    let r = http
        .get("https://api.github.com/repos/iansitooas/SSpotify/releases?per_page=10")
        .header("User-Agent", "Flux-Updater")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let releases = r.json::<Vec<Value>>().await.ok()?;
    for rel in releases {
        if rel.get("draft").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let tag = rel
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim_start_matches(['v', 'V'])
            .to_string();
        if tag.is_empty() {
            continue;
        }
        if let Some(assets) = rel.get("assets").and_then(|v| v.as_array()) {
            for asset in assets {
                let name = asset.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if name.eq_ignore_ascii_case("SSpotify-Setup.exe") {
                    if let Some(dl_url) = asset.get("browser_download_url").and_then(|v| v.as_str()) {
                        return Some((tag, dl_url.to_string()));
                    }
                }
            }
        }
    }
    None
}

#[tauri::command]
async fn updater_check(ctx: State<'_, Arc<AppCtx>>) -> Result<Value, String> {
    // 1. Buscar únicamente el último Release que incluya SSpotify-Setup.exe (evita 404 por releases solo-Android)
    let Some((remote_tag, _)) = find_latest_pc_release(&ctx.proxy.http).await else {
        return Ok(json!({ "ok": false, "hasUpdate": false, "localVersion": APP_VERSION, "error": "No hay actualización de PC disponible todavía" }));
    };

    let has_update = parse_semver_tuple(&remote_tag) > parse_semver_tuple(APP_VERSION);
    Ok(json!({
        "ok": true,
        "hasUpdate": has_update,
        "localVersion": APP_VERSION,
        "remoteVersion": remote_tag
    }))
}

#[tauri::command]
async fn updater_apply(ctx: State<'_, Arc<AppCtx>>, app: AppHandle) -> Result<Value, String> {
    let url = match find_latest_pc_release(&ctx.proxy.http).await {
        Some((_, u)) => u,
        None => return Err("No se encontró un instalador SSpotify-Setup.exe disponible en los últimos releases.".to_string()),
    };
    let resp = ctx
        .proxy
        .http
        .get(&url)
        .header("User-Agent", "Flux-Updater")
        .timeout(std::time::Duration::from_secs(180))
        .send()
        .await
        .map_err(|e| format!("Error descargando actualizador: {}", e))?;

    if !resp.status().is_success() {
        return Ok(json!({ "ok": false, "error": format!("HTTP {}", resp.status()) }));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Error leyendo instalador: {}", e))?;
    if bytes.len() < 1_000_000 {
        return Ok(json!({ "ok": false, "error": "Instalador incompleto" }));
    }
    let out_path = std::env::temp_dir().join("Flux-Setup.exe");
    fs::write(&out_path, &bytes).map_err(|e| format!("No se pudo guardar instalador: {}", e))?;

    // Instalación silenciosa NSIS (/S): actualiza sin asistente ni reconfigurar todo
    let _ = Command::new(&out_path).arg("/S").spawn();
    let app_clone = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        app_clone.exit(0);
    });
    Ok(json!({ "ok": true, "needsRestart": false }))
}

#[tauri::command]
async fn jam_publish(
    ctx: State<'_, Arc<AppCtx>>,
    room_code: String,
    message: Value,
) -> Result<Value, String> {
    let clean_room: String = room_code
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect::<String>()
        .to_lowercase();
    if clean_room.is_empty() {
        return Ok(json!({ "ok": false }));
    }
    let url = format!("https://ntfy.sh/sspotify_jam_{}", clean_room);
    let body = serde_json::to_string(&message).unwrap_or_default();
    let res = ctx
        .proxy
        .http
        .post(&url)
        .header("User-Agent", "SSpotify-Jam")
        .body(body)
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await;
    Ok(json!({ "ok": res.map(|r| r.status().is_success()).unwrap_or(false) }))
}

#[tauri::command]
fn auth_get_state(ctx: State<Arc<AppCtx>>) -> Value {
    ctx.auth.public_status()
}

#[tauri::command]
fn auth_configure(ctx: State<Arc<AppCtx>>, supabase_url: String, supabase_anon_key: String) -> Value {
    ctx.auth.configure(supabase_url, supabase_anon_key)
}

#[tauri::command]
async fn auth_signup(
    ctx: State<'_, Arc<AppCtx>>,
    email: String,
    password: String,
    username: String,
) -> Result<Value, String> {
    Ok(ctx.auth.signup(email, password, username).await)
}

#[tauri::command]
async fn auth_login(
    ctx: State<'_, Arc<AppCtx>>,
    email: String,
    password: String,
) -> Result<Value, String> {
    Ok(ctx.auth.login(email, password).await)
}

#[tauri::command]
async fn auth_logout(ctx: State<'_, Arc<AppCtx>>) -> Result<Value, String> {
    Ok(ctx.auth.logout().await)
}

#[tauri::command]
async fn auth_oauth_login(ctx: State<'_, Arc<AppCtx>>, provider: String) -> Result<Value, String> {
    Ok(ctx.auth.oauth_login(provider).await)
}

#[tauri::command]
async fn auth_sync_push(
    ctx: State<'_, Arc<AppCtx>>,
    theme: Option<String>,
    recent_json: Option<Value>,
) -> Result<Value, String> {
    let lib = {
        let _g = ctx.lib_lock.lock();
        ctx.load_library()
    };
    Ok(ctx
        .auth
        .sync_push(
            lib,
            theme.unwrap_or_else(|| "pistachio".to_string()),
            recent_json.unwrap_or_else(|| json!([])),
        )
        .await)
}

#[tauri::command]
async fn auth_sync_pull(ctx: State<'_, Arc<AppCtx>>) -> Result<Value, String> {
    let res = ctx.auth.sync_pull().await;
    if res.get("ok").and_then(|v| v.as_bool()) == Some(true)
        && res.get("found").and_then(|v| v.as_bool()) == Some(true)
    {
        if let Some(cloud_lib) = res.pointer("/data/library_json") {
            let _g = ctx.lib_lock.lock();
            let local_lib = ctx.load_library();
            // Preservar rutas offline locales (filePath) por videoId o id
            let mut local_paths: HashMap<String, (String, String)> = HashMap::new();
            if let Some(ltrs) = local_lib.get("tracks").and_then(|v| v.as_array()) {
                for t in ltrs {
                    let fp = t.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
                    if !fp.is_empty() && Path::new(fp).exists() {
                        let cov = t.get("coverPath").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        if let Some(vid) = t.get("videoId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            local_paths.insert(format!("v:{}", vid), (fp.to_string(), cov.clone()));
                        }
                        if let Some(id) = t.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            local_paths.insert(format!("i:{}", id), (fp.to_string(), cov));
                        }
                    }
                }
            }
            let mut merged = cloud_lib.clone();
            if let Some(ctrs) = merged.get_mut("tracks").and_then(|v| v.as_array_mut()) {
                for t in ctrs.iter_mut() {
                    let vid = t.get("videoId").and_then(|v| v.as_str()).unwrap_or("");
                    let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let hit = if !vid.is_empty() {
                        local_paths.get(&format!("v:{}", vid))
                    } else {
                        None
                    }
                    .or_else(|| local_paths.get(&format!("i:{}", id)));
                    if let Some((fp, cov)) = hit {
                        t["filePath"] = json!(fp);
                        t["storageMode"] = json!("local");
                        if !cov.is_empty() {
                            t["coverPath"] = json!(cov);
                        }
                    }
                }
            }
            ctx.save_library(&merged);
            return Ok(json!({
                "ok": true,
                "found": true,
                "library": merged,
                "theme": res.pointer("/data/theme").cloned().unwrap_or(json!("pistachio")),
                "recent": res.pointer("/data/recent_json").cloned().unwrap_or(json!([]))
            }));
        }
    }
    Ok(res)
}

#[tauri::command]
fn mobile_get_info() -> Value {
    json!({ "ok": true, "port": PROXY_PORT, "url": format!("http://127.0.0.1:{}", PROXY_PORT) })
}

fn main() {
    let app_data = dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("sspotify-desktop")
        .join("data");
    let downloads = dirs::audio_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("SSpotify");
    let covers = app_data.join("covers");
    let cache = app_data.join("stream_cache");
    let lib_file = app_data.join("library.json");
    let ytdlp = resolve_bin_path("yt-dlp.exe");
    let ffmpeg = resolve_bin_path("ffmpeg.exe");

    let http_client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .pool_max_idle_per_host(12)
        .tcp_nodelay(true)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let persisted_urls = ProxySharedState::load_persisted_url_cache(&cache);
    let proxy = Arc::new(ProxySharedState {
        http: http_client,
        cache_dir: cache,
        covers_dir: covers.clone(),
        ytdlp_path: ytdlp.clone(),
        url_cache: Mutex::new(persisted_urls),
        head_cache: Mutex::new(HashMap::new()),
        inflight_resolve: Mutex::new(HashMap::new()),
        bg_downloads: Mutex::new(HashSet::new()),
        now_playing: Mutex::new(NowPlayingState {
            app: "Flux".to_string(),
            version: APP_VERSION.to_string(),
            status: "idle".to_string(),
            ..Default::default()
        }),
        library_file: lib_file.clone(),
    });

    let auth_http = proxy.http.clone();
    let ctx = Arc::new(AppCtx {
        data_dir: app_data.clone(),
        downloads_dir: downloads,
        covers_dir: covers,
        library_file: lib_file,
        ytdlp_path: ytdlp,
        ffmpeg_path: ffmpeg,
        proxy: proxy.clone(),
        discord: Arc::new(DiscordRpc::new()),
        auth: Arc::new(CloudAuth::new(app_data, auth_http)),
        smtc_tx: Mutex::new(None),
        cancel_dl: Arc::new(AtomicBool::new(false)),
        lib_lock: Mutex::new(()),
    });

    let ctx_setup = Arc::clone(&ctx);

    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let action = match shortcut.key {
                        Code::MediaPlayPause => Some("play-pause"),
                        Code::MediaTrackNext => Some("next"),
                        Code::MediaTrackPrevious => Some("previous"),
                        Code::MediaStop => Some("stop"),
                        _ => None,
                    };
                    if let Some(act) = action {
                        let _ = app.emit("media-key", act);
                    }
                })
                .build(),
        )
        .manage(ctx)
        .setup(move |app| {
            let p = proxy.clone();
            tauri::async_runtime::spawn(async move {
                start_proxy_server(p);
            });

            // Registrar teclas multimedia globales (funcionan en segundo plano / juegos)
            for code in [
                Code::MediaPlayPause,
                Code::MediaTrackNext,
                Code::MediaTrackPrevious,
                Code::MediaStop,
            ] {
                let _ = app.global_shortcut().register(Shortcut::new(None, code));
            }

            // Integración nativa con Windows SMTC (System Media Transport Controls)
            #[cfg(windows)]
            {
                if let Some(win) = app.get_webview_window("main") {
                    if let Ok(hwnd) = win.hwnd() {
                        let hwnd_raw = hwnd.0 as isize;
                        let app_smtc = app.handle().clone();
                        let (tx, rx) = std::sync::mpsc::channel::<SmtcUpdate>();
                        if let Ok(mut g) = ctx_setup.smtc_tx.lock() {
                            *g = Some(tx);
                        }
                        std::thread::spawn(move || {
                            let config = PlatformConfig {
                                dbus_name: "flux",
                                display_name: "Flux",
                                hwnd: Some(hwnd_raw as *mut std::ffi::c_void),
                            };
                            if let Ok(mut controls) = MediaControls::new(config) {
                                let _ = controls.attach(move |event: MediaControlEvent| {
                                    let act = match event {
                                        MediaControlEvent::Play => Some("play"),
                                        MediaControlEvent::Pause => Some("pause"),
                                        MediaControlEvent::Toggle => Some("play-pause"),
                                        MediaControlEvent::Next => Some("next"),
                                        MediaControlEvent::Previous => Some("previous"),
                                        MediaControlEvent::Stop => Some("stop"),
                                        _ => None,
                                    };
                                    if let Some(a) = act {
                                        let _ = app_smtc.emit("media-key", a);
                                    }
                                });
                                while let Ok(msg) = rx.recv() {
                                    match msg {
                                        SmtcUpdate::State {
                                            title,
                                            artist,
                                            cover_url,
                                            playing,
                                        } => {
                                            if !title.is_empty() {
                                                let _ = controls.set_metadata(MediaMetadata {
                                                    title: Some(&title),
                                                    artist: if artist.is_empty() {
                                                        None
                                                    } else {
                                                        Some(&artist)
                                                    },
                                                    cover_url: if cover_url.starts_with("http") {
                                                        Some(&cover_url)
                                                    } else {
                                                        None
                                                    },
                                                    ..Default::default()
                                                });
                                            }
                                            let pb = if playing {
                                                MediaPlayback::Playing { progress: None }
                                            } else {
                                                MediaPlayback::Paused { progress: None }
                                            };
                                            let _ = controls.set_playback(pb);
                                        }
                                    }
                                }
                            }
                        });
                    }
                }
            }

            // Icono en la bandeja del sistema (System Tray) con controles rápidos
            let show_item = MenuItem::with_id(app, "tray_show", "Mostrar / Ocultar Flux", true, None::<&str>)?;
            let play_item = MenuItem::with_id(app, "tray_play_pause", "Reproducir / Pausar", true, None::<&str>)?;
            let next_item = MenuItem::with_id(app, "tray_next", "Siguiente canción", true, None::<&str>)?;
            let prev_item = MenuItem::with_id(app, "tray_prev", "Canción anterior", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "tray_quit", "Salir de Flux", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[&show_item, &play_item, &next_item, &prev_item, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::with_id("flux-tray")
                .menu(&tray_menu)
                .tooltip("Flux")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray_show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            if win.is_visible().unwrap_or(true) {
                                let _ = win.hide();
                            } else {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                    }
                    "tray_play_pause" => {
                        let _ = app.emit("media-key", "play-pause");
                    }
                    "tray_next" => {
                        let _ = app.emit("media-key", "next");
                    }
                    "tray_prev" => {
                        let _ = app.emit("media-key", "previous");
                    }
                    "tray_quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(win) = tray.app_handle().get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            library_get,
            playlist_create,
            playlist_delete,
            playlist_set_cover,
            playlist_toggle_track,
            playlist_add_stream_track,
            playlist_reorder_tracks,
            library_reorder_tracks,
            playlist_export_code,
            track_delete,
            profile_update,
            source_analyze,
            artist_get_photo,
            artist_get_tracks,
            stream_resolve,
            search_prefetch,
            track_prefetch,
            playlist_precache,
            download_start,
            download_cancel,
            recommend_get,
            lyrics_fetch,
            presence_update,
            jam_publish,
            shell_open_external,
            folder_open_downloads,
            folder_show_in_explorer,
            image_pick_file,
            folder_import_local_mp3s,
            updater_get_info,
            updater_check,
            updater_apply,
            auth_get_state,
            auth_configure,
            auth_signup,
            auth_login,
            auth_logout,
            auth_oauth_login,
            auth_sync_push,
            auth_sync_pull,
            mobile_get_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running SSpotify Tauri");
}
