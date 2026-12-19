use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use tower_http::cors::{Any, CorsLayer};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const PROXY_PORT: u16 = 4848;
const DEFAULT_CACHE_LIMIT_MB: u64 = 5120;
const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ANDROID_VR_UA: &str = "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct CachedStreamEntry {
    pub file_name: String,
    pub mime_type: String,
    pub size: u64,
    pub last_played_at: u64,
    pub title: String,
    pub artist: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct MemStreamUrl {
    pub url: String,
    pub mime_type: String,
    pub user_agent: String,
    pub fetched_at: u64,
}

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct NowPlayingState {
    pub app: String,
    pub version: String,
    pub playing: bool,
    pub status: String,
    #[serde(rename = "trackId")]
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub display: String,
    #[serde(rename = "currentTime")]
    pub current_time: u64,
    pub duration: u64,
    #[serde(rename = "coverUrl")]
    pub cover_url: String,
    #[serde(rename = "progressPercent")]
    pub progress_percent: f64,
}

pub type HeadChunkEntry = (Vec<u8>, String, u64);

pub struct ProxySharedState {
    pub http: reqwest::Client,
    pub cache_dir: PathBuf,
    pub covers_dir: PathBuf,
    pub ytdlp_path: PathBuf,
    pub url_cache: Mutex<HashMap<String, MemStreamUrl>>,
    pub head_cache: Mutex<HashMap<String, HeadChunkEntry>>,
    pub inflight_resolve: Mutex<HashMap<String, Arc<tokio::sync::Notify>>>,
    pub bg_downloads: Mutex<HashSet<String>>,
    pub now_playing: Mutex<NowPlayingState>,
    pub library_file: PathBuf,
}

impl ProxySharedState {
    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn index_path(&self) -> PathBuf {
        self.cache_dir.join("index.json")
    }

    fn url_cache_path(&self) -> PathBuf {
        self.cache_dir.join("url_cache.json")
    }

    pub fn load_persisted_url_cache(cache_dir: &std::path::Path) -> HashMap<String, MemStreamUrl> {
        let p = cache_dir.join("url_cache.json");
        let raw = match fs::read_to_string(&p) {
            Ok(s) => s,
            Err(_) => return HashMap::new(),
        };
        let mut map: HashMap<String, MemStreamUrl> =
            serde_json::from_str(&raw).unwrap_or_default();
        let now = Self::now_ms();
        let ttl = 3 * 60 * 60 * 1000;
        map.retain(|_, v| now.saturating_sub(v.fetched_at) < ttl);
        map
    }

    fn save_persisted_url_cache(&self) {
        let snapshot: HashMap<String, MemStreamUrl> = match self.url_cache.lock() {
            Ok(g) => g.clone(),
            Err(_) => return,
        };
        let _ = fs::create_dir_all(&self.cache_dir);
        if let Ok(s) = serde_json::to_string(&snapshot) {
            let _ = fs::write(self.url_cache_path(), s);
        }
    }

    pub fn load_cache_index(&self) -> HashMap<String, CachedStreamEntry> {
        let _ = fs::create_dir_all(&self.cache_dir);
        fs::read_to_string(self.index_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save_cache_index(&self, idx: &HashMap<String, CachedStreamEntry>) {
        let _ = fs::create_dir_all(&self.cache_dir);
        if let Ok(s) = serde_json::to_string_pretty(idx) {
            let _ = fs::write(self.index_path(), s);
        }
    }

    pub fn get_cached_file(&self, video_id: &str) -> Option<(PathBuf, CachedStreamEntry)> {
        let mut idx = self.load_cache_index();
        let entry = idx.get_mut(video_id)?;
        let full = self.cache_dir.join(&entry.file_name);
        if !full.exists() {
            idx.remove(video_id);
            self.save_cache_index(&idx);
            return None;
        }
        entry.last_played_at = Self::now_ms();
        let cloned = entry.clone();
        self.save_cache_index(&idx);
        Some((full, cloned))
    }

    pub fn enforce_lru_limit(&self) {
        let limit_bytes = DEFAULT_CACHE_LIMIT_MB * 1024 * 1024;
        let mut idx = self.load_cache_index();
        let mut items: Vec<(String, PathBuf, u64, u64)> = Vec::new();
        let mut total: u64 = 0;

        for (vid, meta) in idx.iter() {
            let fp = self.cache_dir.join(&meta.file_name);
            if fp.exists() {
                let sz = fs::metadata(&fp).map(|m| m.len()).unwrap_or(meta.size);
                total += sz;
                items.push((vid.clone(), fp, sz, meta.last_played_at));
            }
        }
        if total <= limit_bytes {
            return;
        }
        items.sort_by_key(|x| x.3);
        for (vid, fp, sz, _) in items {
            if total <= limit_bytes {
                break;
            }
            let _ = fs::remove_file(&fp);
            idx.remove(&vid);
            total = total.saturating_sub(sz);
        }
        self.save_cache_index(&idx);
    }

    async fn resolve_via_innertube(&self, video_id: &str) -> Option<MemStreamUrl> {
        let body = json!({
            "videoId": video_id,
            "context": {
                "client": {
                    "clientName": "ANDROID_VR",
                    "clientVersion": "1.60.19",
                    "deviceMake": "Oculus",
                    "deviceModel": "Quest 3",
                    "osName": "Android",
                    "osVersion": "12L",
                    "androidSdkVersion": 32,
                    "hl": "es",
                    "gl": "AR"
                }
            },
            "contentCheckOk": true,
            "racyCheckOk": true
        });

        let resp = self
            .http
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .header("User-Agent", ANDROID_VR_UA)
            .timeout(std::time::Duration::from_secs(3))
            .json(&body)
            .send()
            .await
            .ok()?;

        if !resp.status().is_success() {
            return None;
        }
        let data: Value = resp.json().await.ok()?;
        let formats = data
            .pointer("/streamingData/adaptiveFormats")
            .and_then(|v| v.as_array())?;

        // Priorizar audio/webm (Opus itag 251) por compatibilidad 100% WebView2 + HTTP 206 Range
        let mut best_webm: Option<(u64, String, String)> = None;
        let mut best_any: Option<(u64, String, String)> = None;
        for f in formats {
            let url = match f.get("url").and_then(|v| v.as_str()) {
                Some(u) if u.starts_with("http") => u,
                _ => continue,
            };
            let mime = f
                .get("mimeType")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !mime.starts_with("audio/") {
                continue;
            }
            let br = f.get("bitrate").and_then(|v| v.as_u64()).unwrap_or(0);
            let clean_mime = mime.split(';').next().unwrap_or("audio/webm").trim().to_string();
            if clean_mime.contains("webm") {
                if best_webm.as_ref().map(|b| br > b.0).unwrap_or(true) {
                    best_webm = Some((br, url.to_string(), clean_mime));
                }
            } else if best_any.as_ref().map(|b| br > b.0).unwrap_or(true) {
                best_any = Some((br, url.to_string(), clean_mime));
            }
        }

        let (_, url, mime_type) = best_webm.or(best_any)?;
        Some(MemStreamUrl {
            url,
            mime_type,
            user_agent: ANDROID_VR_UA.to_string(),
            fetched_at: Self::now_ms(),
        })
    }

    async fn resolve_via_ytdlp(&self, video_id: &str) -> Option<MemStreamUrl> {
        let ytdlp = self.ytdlp_path.clone();
        let vid = video_id.to_string();
        let resolved_url = tokio::task::spawn_blocking(move || {
            let mut cmd = Command::new(&ytdlp);
            cmd.args([
                "-g",
                "-f",
                "bestaudio[ext=webm]/bestaudio",
                "--no-playlist",
                "--no-warnings",
                "--no-config",
                "--force-ipv4",
                "--socket-timeout",
                "8",
                "--no-check-certificates",
                &format!("https://www.youtube.com/watch?v={}", vid),
            ]);
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);
            let out = cmd.output().ok()?;
            let stdout = String::from_utf8_lossy(&out.stdout);
            stdout
                .lines()
                .map(|l| l.trim())
                .find(|l| l.starts_with("http"))
                .map(|s| s.to_string())
        })
        .await
        .ok()
        .flatten()?;

        Some(MemStreamUrl {
            url: resolved_url,
            mime_type: "audio/webm".to_string(),
            user_agent: CHROME_UA.to_string(),
            fetched_at: Self::now_ms(),
        })
    }

    pub async fn resolve_fresh_stream_url(
        &self,
        video_id: &str,
        force_refresh: bool,
    ) -> Option<MemStreamUrl> {
        let now = Self::now_ms();
        if !force_refresh {
            if let Ok(cache) = self.url_cache.lock() {
                if let Some(m) = cache.get(video_id) {
                    if now.saturating_sub(m.fetched_at) < 3 * 60 * 60 * 1000 {
                        return Some(m.clone());
                    }
                }
            }
        }

        // Deduplicar resoluciones simultáneas del mismo videoId (prefetch + play)
        let mut waiter: Option<Arc<tokio::sync::Notify>> = None;
        let mut is_leader = false;
        if let Ok(mut inf) = self.inflight_resolve.lock() {
            if let Some(n) = inf.get(video_id) {
                waiter = Some(Arc::clone(n));
            } else {
                let n = Arc::new(tokio::sync::Notify::new());
                inf.insert(video_id.to_string(), Arc::clone(&n));
                waiter = Some(n);
                is_leader = true;
            }
        }

        if !is_leader {
            if let Some(n) = waiter {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(4), n.notified()).await;
            }
            if let Ok(cache) = self.url_cache.lock() {
                if let Some(m) = cache.get(video_id) {
                    return Some(m.clone());
                }
            }
        }

        // 1. Camino ultra rápido (~250ms): InnerTube ANDROID_VR directo en Rust (sin arrancar Python/yt-dlp)
        let info = match self.resolve_via_innertube(video_id).await {
            Some(i) => Some(i),
            // 2. Fallback automático a yt-dlp.exe si InnerTube no devuelve URL directa
            None => self.resolve_via_ytdlp(video_id).await,
        };

        if let Some(ref resolved) = info {
            if let Ok(mut cache) = self.url_cache.lock() {
                cache.insert(video_id.to_string(), resolved.clone());
            }
            self.save_persisted_url_cache();
        }

        if is_leader {
            if let Ok(mut inf) = self.inflight_resolve.lock() {
                if let Some(n) = inf.remove(video_id) {
                    n.notify_waiters();
                }
            }
        }

        info
    }

    pub fn prefetch_stream_url(self: &Arc<Self>, video_id: String) {
        if video_id.is_empty() {
            return;
        }
        if self.get_cached_file(&video_id).is_some() {
            return;
        }
        if let Ok(cache) = self.url_cache.lock() {
            if let Some(m) = cache.get(&video_id) {
                if Self::now_ms().saturating_sub(m.fetched_at) < 2 * 60 * 60 * 1000 {
                    return;
                }
            }
        }
        let state = Arc::clone(self);
        tokio::spawn(async move {
            let _ = state.resolve_fresh_stream_url(&video_id, false).await;
        });
    }

    pub fn prefetch_head_chunk(self: &Arc<Self>, video_id: String) {
        if video_id.is_empty() || self.get_cached_file(&video_id).is_some() {
            return;
        }
        if let Ok(hc) = self.head_cache.lock() {
            if hc.contains_key(&video_id) {
                return;
            }
        }
        let state = Arc::clone(self);
        tokio::spawn(async move {
            let Some(info) = state.resolve_fresh_stream_url(&video_id, false).await else {
                return;
            };
            let Ok(resp) = state
                .http
                .get(&info.url)
                .header("User-Agent", &info.user_agent)
                .header(header::RANGE, "bytes=0-262143")
                .timeout(std::time::Duration::from_secs(5))
                .send()
                .await
            else {
                return;
            };
            if !(resp.status().is_success() || resp.status().as_u16() == 206) {
                return;
            }
            let total_size = resp
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split('/').nth(1))
                .and_then(|n| n.trim().parse::<u64>().ok())
                .unwrap_or(0);
            let mime = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or(&info.mime_type)
                .to_string();
            let Ok(bytes) = resp.bytes().await else {
                return;
            };
            if bytes.len() < 16_384 {
                return;
            }
            let real_total = if total_size >= bytes.len() as u64 {
                total_size
            } else {
                bytes.len() as u64
            };
            if let Ok(mut hc) = state.head_cache.lock() {
                if hc.len() >= 40 {
                    if let Some(k) = hc.keys().next().cloned() {
                        hc.remove(&k);
                    }
                }
                hc.insert(video_id, (bytes.to_vec(), mime, real_total));
            }
        });
    }

    /// Pre-carga una canción en la caché LRU de 3 GB en segundo plano para reproducción instantánea (0 ms)
    pub async fn precache_track_to_disk(
        self: &Arc<Self>,
        video_id: String,
        title: String,
        artist: String,
    ) {
        if video_id.is_empty() || self.get_cached_file(&video_id).is_some() {
            return;
        }
        let Some(info) = self.resolve_fresh_stream_url(&video_id, false).await else {
            return;
        };
        spawn_bg_cache_download(
            Arc::clone(self),
            video_id,
            info.url,
            info.mime_type,
            info.user_agent,
            title,
            artist,
            0,
        );
    }
}

pub fn parse_duration_to_sec(text: &str) -> u64 {
    let parts: Vec<&str> = text.trim().split(':').collect();
    match parts.len() {
        2 => {
            let m: u64 = parts[0].parse().unwrap_or(0);
            let s: u64 = parts[1].parse().unwrap_or(0);
            m * 60 + s
        }
        3 => {
            let h: u64 = parts[0].parse().unwrap_or(0);
            let m: u64 = parts[1].parse().unwrap_or(0);
            let s: u64 = parts[2].parse().unwrap_or(0);
            h * 3600 + m * 60 + s
        }
        _ => 0,
    }
}

pub async fn search_yt_music_innertube(
    client: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Vec<Value> {
    let body = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20241120.01.00",
                "hl": "es",
                "gl": "AR"
            }
        },
        "query": query.trim(),
        "params": "EgWKAQIIAWoMEAMQBBAJEAoQBRAV"
    });

    let resp = match client
        .post("https://music.youtube.com/youtubei/v1/search?prettyPrint=false")
        .header("User-Agent", CHROME_UA)
        .header("Origin", "https://music.youtube.com")
        .json(&body)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        _ => return vec![],
    };

    let data: Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return vec![],
    };

    let mut items = Vec::new();
    let mut seen = HashSet::new();

    fn walk(
        node: &Value,
        query: &str,
        limit: usize,
        seen: &mut HashSet<String>,
        items: &mut Vec<Value>,
    ) {
        if items.len() >= limit {
            return;
        }
        if let Some(obj) = node.as_object() {
            if let Some(r) = obj.get("musicResponsiveListItemRenderer") {
                let vid = r
                    .pointer("/playlistItemData/videoId")
                    .or_else(|| r.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !vid.is_empty() && seen.insert(vid.to_string()) {
                    let mut cols: Vec<String> = Vec::new();
                    if let Some(fc) = r.get("flexColumns").and_then(|v| v.as_array()) {
                        for c in fc {
                            if let Some(runs) = c
                                .pointer("/musicResponsiveListItemFlexColumnRenderer/text/runs")
                                .and_then(|v| v.as_array())
                            {
                                let s: String = runs
                                    .iter()
                                    .filter_map(|x| x.get("text").and_then(|t| t.as_str()))
                                    .collect();
                                let t = s.trim().to_string();
                                if !t.is_empty() {
                                    cols.push(t);
                                }
                            }
                        }
                    }
                    let title = cols.first().cloned().unwrap_or_else(|| query.to_string());
                    let sub = cols.get(1).cloned().unwrap_or_default();
                    let mut duration = 0u64;
                    let mut artist = String::new();
                    for part in sub.split('•').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                        let sec = parse_duration_to_sec(part);
                        if sec > 0 {
                            duration = sec;
                        } else if artist.is_empty()
                            && !matches!(
                                part.to_lowercase().as_str(),
                                "canción" | "song" | "video" | "álbum" | "album"
                            )
                            && !(part.len() == 4 && part.chars().all(|c| c.is_ascii_digit()))
                        {
                            artist = part.to_string();
                        }
                    }
                    if artist.is_empty() {
                        artist = "YouTube Music".to_string();
                    }

                    let mut thumb = r
                        .pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| arr.last())
                        .and_then(|t| t.get("url"))
                        .and_then(|u| u.as_str())
                        .unwrap_or("")
                        .to_string();
                    if let Some(pos) = thumb.find("=w") {
                        thumb = format!("{}=w544-h544-l90-rj", &thumb[..pos]);
                    }
                    if thumb.is_empty() {
                        thumb = format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid);
                    }

                    items.push(json!({
                        "videoId": vid,
                        "title": title,
                        "artist": artist,
                        "duration": duration,
                        "thumbnail": thumb,
                        "url": format!("https://www.youtube.com/watch?v={}", vid)
                    }));
                }
                return;
            }
            for v in obj.values() {
                walk(v, query, limit, seen, items);
                if items.len() >= limit {
                    break;
                }
            }
        } else if let Some(arr) = node.as_array() {
            for v in arr {
                walk(v, query, limit, seen, items);
                if items.len() >= limit {
                    break;
                }
            }
        }
    }

    walk(&data, query, limit, &mut seen, &mut items);
    items
}

fn spotify_base62_to_hex(b62: &str) -> Option<String> {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let mut n: u128 = 0;
    for b in b62.bytes() {
        let pos = ALPHABET.iter().position(|&c| c == b)? as u128;
        n = n.checked_mul(62)?.checked_add(pos)?;
    }
    Some(format!("{:032x}", n))
}

pub async fn analyze_spotify_url(
    client: &reqwest::Client,
    raw_url: &str,
) -> Option<(String, String, Vec<Value>)> {
    let lower = raw_url.to_lowercase();
    let kind = if lower.contains("/playlist/") {
        "playlist"
    } else if lower.contains("/album/") {
        "album"
    } else if lower.contains("/track/") {
        "track"
    } else {
        return None;
    };

    let marker = format!("/{}/", kind);
    let idx = lower.find(&marker)?;
    let after = &raw_url[idx + marker.len()..];
    let id: String = after
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect();
    if id.len() < 10 {
        return None;
    }

    let embed_url = format!("https://open.spotify.com/embed/{}/{}", kind, id);
    let html = client
        .get(&embed_url)
        .header("User-Agent", CHROME_UA)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;

    let start_tag = "<script id=\"__NEXT_DATA__\" type=\"application/json\">";
    let s_idx = html.find(start_tag)? + start_tag.len();
    let rest = &html[s_idx..];
    let e_idx = rest.find("</script>")?;
    let json_str = &rest[..e_idx];
    let data: Value = serde_json::from_str(json_str).ok()?;

    let entity = data.pointer("/props/pageProps/state/data/entity")?;
    let col_title = entity
        .get("name")
        .or_else(|| entity.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("Playlist de Spotify")
        .to_string();

    let cover = entity
        .pointer("/visualIdentity/image/0/url")
        .or_else(|| entity.pointer("/coverArt/sources/0/url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut items = Vec::new();
    if kind == "track" {
        let artist = entity
            .get("artists")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .filter(|s| !s.is_empty())
            .or_else(|| entity.get("subtitle").and_then(|v| v.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| "Spotify".to_string());
        let dur_ms = entity.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
        items.push(json!({
            "title": col_title,
            "artist": artist,
            "duration": dur_ms / 1000,
            "thumbnail": cover,
            "searchQuery": format!("{} - {} audio", artist, col_title)
        }));
    } else if let Some(track_list) = entity.get("trackList").and_then(|v| v.as_array()) {
        for t in track_list {
            let title = t.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
            if title.is_empty() {
                continue;
            }
            let artist = t
                .get("subtitle")
                .and_then(|v| v.as_str())
                .unwrap_or("Spotify")
                .replace('\u{00a0}', " ")
                .trim()
                .to_string();
            let dur_ms = t.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
            let track_thumb = if kind == "playlist" { "" } else { cover.as_str() };
            items.push(json!({
                "title": title,
                "artist": artist,
                "duration": dur_ms / 1000,
                "thumbnail": track_thumb,
                "searchQuery": format!("{} - {} audio", artist, title)
            }));
        }
    }

    if kind == "playlist" && items.len() >= 95 {
        if let Some(tok) = data
            .pointer("/props/pageProps/state/settings/session/accessToken")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            let sp_url = format!(
                "https://spclient.wg.spotify.com/playlist/v2/playlist/{}?decorate=revision,length,attributes",
                id
            );
            if let Ok(sp_resp) = client
                .get(&sp_url)
                .header("Authorization", format!("Bearer {}", tok))
                .header("Accept", "application/json")
                .timeout(std::time::Duration::from_secs(10))
                .send()
                .await
            {
                if sp_resp.status().is_success() {
                    if let Ok(sp_json) = sp_resp.json::<Value>().await {
                        if let Some(sp_items) = sp_json
                            .pointer("/contents/items")
                            .and_then(|v| v.as_array())
                        {
                            let already = items.len();
                            if sp_items.len() > already {
                                let remaining: Vec<(usize, String)> = sp_items
                                    .iter()
                                    .skip(already)
                                    .take(900)
                                    .enumerate()
                                    .filter_map(|(i, it)| {
                                        let uri = it.get("uri").and_then(|v| v.as_str())?;
                                        let b62 = uri.strip_prefix("spotify:track:")?;
                                        let hex = spotify_base62_to_hex(b62)?;
                                        Some((i, hex))
                                    })
                                    .collect();

                                let tok_owned = tok.to_string();
                                let cover_owned = cover.clone();
                                let mut fetched: Vec<(usize, Value)> = futures_util::stream::iter(remaining)
                                    .map(|(ord, hex)| {
                                        let c = client.clone();
                                        let t = tok_owned.clone();
                                        let cov = cover_owned.clone();
                                        async move {
                                            let murl = format!(
                                                "https://spclient.wg.spotify.com/metadata/4/track/{}",
                                                hex
                                            );
                                            let r = c
                                                .get(&murl)
                                                .header("Authorization", format!("Bearer {}", t))
                                                .header("Accept", "application/json")
                                                .timeout(std::time::Duration::from_secs(8))
                                                .send()
                                                .await
                                                .ok()?;
                                            if !r.status().is_success() {
                                                return None;
                                            }
                                            let mj: Value = r.json().await.ok()?;
                                            let title = mj.get("name").and_then(|v| v.as_str())?.trim().to_string();
                                            if title.is_empty() {
                                                return None;
                                            }
                                            let artist = mj
                                                .get("artist")
                                                .and_then(|v| v.as_array())
                                                .map(|arr| {
                                                    arr.iter()
                                                        .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                                                        .collect::<Vec<_>>()
                                                        .join(", ")
                                                })
                                                .filter(|s| !s.is_empty())
                                                .unwrap_or_else(|| "Spotify".to_string());
                                            let dur_ms = mj.get("duration").and_then(|v| v.as_u64()).unwrap_or(0);
                                            let alb_cov = mj
                                                .pointer("/album/cover_group/image/0/file_id")
                                                .and_then(|v| v.as_str())
                                                .map(|fid| format!("https://i.scdn.co/image/{}", fid))
                                                .unwrap_or_default();
                                            Some((
                                                ord,
                                                json!({
                                                    "title": title,
                                                    "artist": artist,
                                                    "duration": dur_ms / 1000,
                                                    "thumbnail": alb_cov,
                                                    "searchQuery": format!("{} - {} audio", artist, title)
                                                }),
                                            ))
                                        }
                                    })
                                    .buffer_unordered(16)
                                    .filter_map(|x| async move { x })
                                    .collect()
                                    .await;

                                fetched.sort_by_key(|(ord, _)| *ord);
                                for (_, item_val) in fetched {
                                    items.push(item_val);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if items.is_empty() {
        return None;
    }
    let src_type = format!("spotify-{}", kind);
    Some((src_type, col_title, items))
}

pub async fn analyze_youtube_playlist_url(
    client: &reqwest::Client,
    ytdlp_path: &std::path::Path,
    raw_url: &str,
) -> Option<(String, Vec<Value>)> {
    let list_id = raw_url
        .split("list=")
        .nth(1)
        .map(|s| {
            s.chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect::<String>()
        })
        .unwrap_or_default();

    if !list_id.is_empty() {
        let browse_id = if list_id.starts_with("VL") {
            list_id.clone()
        } else {
            format!("VL{}", list_id)
        };
        let body = json!({
            "context": {
                "client": {
                    "clientName": "WEB_REMIX",
                    "clientVersion": "1.20241120.01.00",
                    "hl": "es",
                    "gl": "AR"
                }
            },
            "browseId": browse_id
        });
        if let Ok(resp) = client
            .post("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")
            .header("User-Agent", CHROME_UA)
            .header("Origin", "https://music.youtube.com")
            .timeout(std::time::Duration::from_secs(8))
            .json(&body)
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(data) = resp.json::<Value>().await {
                    let title = data
                        .pointer("/header/musicDetailHeaderRenderer/title/runs/0/text")
                        .or_else(|| data.pointer("/header/musicResponsiveHeaderRenderer/title/runs/0/text"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Playlist de YouTube")
                        .to_string();

                    let mut items = Vec::new();
                    let mut seen = HashSet::new();
                    fn walk_pl(
                        node: &Value,
                        seen: &mut HashSet<String>,
                        items: &mut Vec<Value>,
                    ) {
                        if items.len() >= 1000 {
                            return;
                        }
                        if let Some(obj) = node.as_object() {
                            if let Some(r) = obj.get("musicResponsiveListItemRenderer") {
                                let vid = r
                                    .pointer("/playlistItemData/videoId")
                                    .or_else(|| r.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                if !vid.is_empty() && seen.insert(vid.to_string()) {
                                    let mut cols: Vec<String> = Vec::new();
                                    if let Some(fc) = r.get("flexColumns").and_then(|v| v.as_array()) {
                                        for c in fc {
                                            if let Some(runs) = c
                                                .pointer("/musicResponsiveListItemFlexColumnRenderer/text/runs")
                                                .and_then(|v| v.as_array())
                                            {
                                                let s: String = runs
                                                    .iter()
                                                    .filter_map(|x| x.get("text").and_then(|t| t.as_str()))
                                                    .collect();
                                                let t = s.trim().to_string();
                                                if !t.is_empty() {
                                                    cols.push(t);
                                                }
                                            }
                                        }
                                    }
                                    let t_name = cols.first().cloned().unwrap_or_default();
                                    if !t_name.is_empty() {
                                        let artist = cols.get(1).cloned().unwrap_or_else(|| "YouTube Music".to_string());
                                        let mut thumb = r
                                            .pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                                            .and_then(|v| v.as_array())
                                            .and_then(|arr| arr.last())
                                            .and_then(|t| t.get("url"))
                                            .and_then(|u| u.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                        if thumb.is_empty() {
                                            thumb = format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid);
                                        }
                                        items.push(json!({
                                            "videoId": vid,
                                            "title": t_name,
                                            "artist": artist,
                                            "duration": 0,
                                            "thumbnail": thumb,
                                            "url": format!("https://www.youtube.com/watch?v={}", vid)
                                        }));
                                    }
                                }
                                return;
                            }
                            for v in obj.values() {
                                walk_pl(v, seen, items);
                            }
                        } else if let Some(arr) = node.as_array() {
                            for v in arr {
                                walk_pl(v, seen, items);
                            }
                        }
                    }
                    walk_pl(&data, &mut seen, &mut items);

                    // Seguir tokens de continuación para playlists de YouTube con más de 100 canciones
                    fn find_continuation(node: &Value) -> Option<String> {
                        if let Some(obj) = node.as_object() {
                            if let Some(c) = node
                                .pointer("/nextContinuationData/continuation")
                                .and_then(|v| v.as_str())
                            {
                                if !c.is_empty() {
                                    return Some(c.to_string());
                                }
                            }
                            for v in obj.values() {
                                if let Some(found) = find_continuation(v) {
                                    return Some(found);
                                }
                            }
                        } else if let Some(arr) = node.as_array() {
                            for v in arr {
                                if let Some(found) = find_continuation(v) {
                                    return Some(found);
                                }
                            }
                        }
                        None
                    }

                    let mut next_cont = find_continuation(&data);
                    let mut pages = 0usize;
                    while let Some(ctok) = next_cont {
                        if pages >= 10 || items.len() >= 1000 {
                            break;
                        }
                        pages += 1;
                        let cbody = json!({
                            "context": {
                                "client": {
                                    "clientName": "WEB_REMIX",
                                    "clientVersion": "1.20241120.01.00",
                                    "hl": "es",
                                    "gl": "AR"
                                }
                            }
                        });
                        let curl = format!(
                            "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false&continuation={}&type=next",
                            urlencoding::encode(&ctok)
                        );
                        let cresp = client
                            .post(&curl)
                            .header("User-Agent", CHROME_UA)
                            .header("Origin", "https://music.youtube.com")
                            .timeout(std::time::Duration::from_secs(8))
                            .json(&cbody)
                            .send()
                            .await;
                        if let Ok(r) = cresp {
                            if r.status().is_success() {
                                if let Ok(cdata) = r.json::<Value>().await {
                                    let prev_len = items.len();
                                    walk_pl(&cdata, &mut seen, &mut items);
                                    if items.len() == prev_len {
                                        break;
                                    }
                                    next_cont = find_continuation(&cdata);
                                    continue;
                                }
                            }
                        }
                        break;
                    }

                    if !items.is_empty() {
                        return Some((title, items));
                    }
                }
            }
        }
    }

    // Fallback yt-dlp --flat-playlist
    let ytdlp = ytdlp_path.to_path_buf();
    let url = raw_url.to_string();
    tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new(&ytdlp);
        cmd.args([
            "--flat-playlist",
            "--dump-single-json",
            "--no-warnings",
            "--force-ipv4",
            &url,
        ]);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let out = cmd.output().ok()?;
        let data: Value = serde_json::from_slice(&out.stdout).ok()?;
        let title = data
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Playlist de YouTube")
            .to_string();
        let mut items = Vec::new();
        if let Some(entries) = data.get("entries").and_then(|v| v.as_array()) {
            for e in entries.iter().take(1000) {
                let vid = e.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let t = e.get("title").and_then(|v| v.as_str()).unwrap_or("");
                if vid.is_empty() || t.is_empty() || t == "[Deleted video]" || t == "[Private video]" {
                    continue;
                }
                let artist = e
                    .get("uploader")
                    .or_else(|| e.get("channel"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("YouTube")
                    .to_string();
                let dur = e.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0) as u64;
                items.push(json!({
                    "videoId": vid,
                    "title": t,
                    "artist": artist,
                    "duration": dur,
                    "thumbnail": format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid),
                    "url": format!("https://www.youtube.com/watch?v={}", vid)
                }));
            }
        }
        if items.is_empty() {
            None
        } else {
            Some((title, items))
        }
    })
    .await
    .ok()
    .flatten()
}

pub async fn search_yt_music_artist(client: &reqwest::Client, query: &str) -> Option<Value> {
    let q_clean = query.trim();
    if q_clean.len() < 2 {
        return None;
    }
    let body = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20241120.01.00",
                "hl": "es",
                "gl": "AR"
            }
        },
        "query": q_clean,
        "params": "EgWKAQIgAWoMEAMQBBAJEAoQBRAV"
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/search?prettyPrint=false")
        .header("User-Agent", CHROME_UA)
        .header("Origin", "https://music.youtube.com")
        .timeout(std::time::Duration::from_secs(5))
        .json(&body)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let data: Value = resp.json().await.ok()?;

    fn find_first_artist(node: &Value) -> Option<Value> {
        if let Some(obj) = node.as_object() {
            if let Some(r) = obj.get("musicResponsiveListItemRenderer") {
                let browse_id = r
                    .pointer("/navigationEndpoint/browseEndpoint/browseId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if browse_id.starts_with("UC") {
                    let mut cols: Vec<String> = Vec::new();
                    if let Some(fc) = r.get("flexColumns").and_then(|v| v.as_array()) {
                        for c in fc {
                            if let Some(runs) = c
                                .pointer("/musicResponsiveListItemFlexColumnRenderer/text/runs")
                                .and_then(|v| v.as_array())
                            {
                                let s: String = runs
                                    .iter()
                                    .filter_map(|x| x.get("text").and_then(|t| t.as_str()))
                                    .collect();
                                let t = s.trim().to_string();
                                if !t.is_empty() {
                                    cols.push(t);
                                }
                            }
                        }
                    }
                    let name = cols.first().cloned().unwrap_or_default();
                    if !name.is_empty() {
                        let sub = cols.get(1).cloned().unwrap_or_default();
                        let mut thumb = r
                            .pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                            .and_then(|v| v.as_array())
                            .and_then(|arr| arr.last())
                            .and_then(|t| t.get("url"))
                            .and_then(|u| u.as_str())
                            .unwrap_or("")
                            .to_string();
                        if let Some(pos) = thumb.find("=w") {
                            thumb = format!("{}=w544-h544-l90-rj", &thumb[..pos]);
                        }
                        return Some(json!({
                            "name": name,
                            "browseId": browse_id,
                            "subscribers": sub,
                            "thumbnail": thumb
                        }));
                    }
                }
            }
            for v in obj.values() {
                if let Some(found) = find_first_artist(v) {
                    return Some(found);
                }
            }
        } else if let Some(arr) = node.as_array() {
            for v in arr {
                if let Some(found) = find_first_artist(v) {
                    return Some(found);
                }
            }
        }
        None
    }

    let artist = find_first_artist(&data)?;
    let artist_name = artist
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let q_lower = q_clean.to_lowercase();

    // Mostrar banner de artista cuando la búsqueda coincide con el nombre del artista
    let matches_artist = artist_name == q_lower
        || artist_name.contains(&q_lower)
        || q_lower.contains(&artist_name)
        || q_lower
            .split_whitespace()
            .filter(|w| w.len() >= 3)
            .any(|w| artist_name.contains(w));

    if matches_artist {
        Some(artist)
    } else {
        None
    }
}

pub async fn get_yt_music_artist_tracks(
    client: &reqwest::Client,
    artist_name: &str,
    browse_id: &str,
    limit: usize,
) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    fn walk_tracks(
        node: &Value,
        default_artist: &str,
        limit: usize,
        seen: &mut HashSet<String>,
        items: &mut Vec<Value>,
    ) {
        if items.len() >= limit {
            return;
        }
        if let Some(obj) = node.as_object() {
            if let Some(r) = obj.get("musicResponsiveListItemRenderer") {
                let vid = r
                    .pointer("/playlistItemData/videoId")
                    .or_else(|| r.pointer("/overlay/musicItemThumbnailOverlayRenderer/content/musicPlayButtonRenderer/playNavigationEndpoint/watchEndpoint/videoId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !vid.is_empty() && seen.insert(vid.to_string()) {
                    let mut cols: Vec<String> = Vec::new();
                    if let Some(fc) = r.get("flexColumns").and_then(|v| v.as_array()) {
                        for c in fc {
                            if let Some(runs) = c
                                .pointer("/musicResponsiveListItemFlexColumnRenderer/text/runs")
                                .and_then(|v| v.as_array())
                            {
                                let s: String = runs
                                    .iter()
                                    .filter_map(|x| x.get("text").and_then(|t| t.as_str()))
                                    .collect();
                                let t = s.trim().to_string();
                                if !t.is_empty() {
                                    cols.push(t);
                                }
                            }
                        }
                    }
                    let title = cols.first().cloned().unwrap_or_default();
                    if !title.is_empty() {
                        let sub = cols.get(1).cloned().unwrap_or_default();
                        let mut duration = 0u64;
                        let mut artist = String::new();
                        for part in sub.split('•').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                            let sec = parse_duration_to_sec(part);
                            if sec > 0 {
                                duration = sec;
                            } else if artist.is_empty()
                                && !part.to_lowercase().contains("reproducciones")
                                && !part.to_lowercase().contains("plays")
                            {
                                artist = part.to_string();
                            }
                        }
                        if artist.is_empty() {
                            artist = default_artist.to_string();
                        }
                        let mut thumb = r
                            .pointer("/thumbnail/musicThumbnailRenderer/thumbnail/thumbnails")
                            .and_then(|v| v.as_array())
                            .and_then(|arr| arr.last())
                            .and_then(|t| t.get("url"))
                            .and_then(|u| u.as_str())
                            .unwrap_or("")
                            .to_string();
                        if let Some(pos) = thumb.find("=w") {
                            thumb = format!("{}=w544-h544-l90-rj", &thumb[..pos]);
                        }
                        if thumb.is_empty() {
                            thumb = format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", vid);
                        }
                        items.push(json!({
                            "videoId": vid,
                            "title": title,
                            "artist": artist,
                            "duration": duration,
                            "thumbnail": thumb,
                            "url": format!("https://www.youtube.com/watch?v={}", vid)
                        }));
                    }
                }
                return;
            }
            for v in obj.values() {
                walk_tracks(v, default_artist, limit, seen, items);
                if items.len() >= limit {
                    break;
                }
            }
        } else if let Some(arr) = node.as_array() {
            for v in arr {
                walk_tracks(v, default_artist, limit, seen, items);
                if items.len() >= limit {
                    break;
                }
            }
        }
    }

    // 1. Consultar página oficial del artista en YouTube Music (browseId) para sacar sus temas principales + playlist de canciones
    if !browse_id.is_empty() {
        let body = json!({
            "context": {
                "client": {
                    "clientName": "WEB_REMIX",
                    "clientVersion": "1.20241120.01.00",
                    "hl": "es",
                    "gl": "AR"
                }
            },
            "browseId": browse_id
        });
        if let Ok(resp) = client
            .post("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")
            .header("User-Agent", CHROME_UA)
            .header("Origin", "https://music.youtube.com")
            .timeout(std::time::Duration::from_secs(7))
            .json(&body)
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(data) = resp.json::<Value>().await {
                    // Buscar si el artista tiene un browseId dedicado a "Todas las canciones" (VLOLAK... / MPAD...)
                    fn find_songs_browse_id(node: &Value) -> Option<String> {
                        if let Some(obj) = node.as_object() {
                            if let Some(shelf) = obj.get("musicShelfRenderer") {
                                if let Some(bid) = shelf
                                    .pointer("/bottomEndpoint/browseEndpoint/browseId")
                                    .and_then(|v| v.as_str())
                                {
                                    if !bid.is_empty() {
                                        return Some(bid.to_string());
                                    }
                                }
                            }
                            for v in obj.values() {
                                if let Some(found) = find_songs_browse_id(v) {
                                    return Some(found);
                                }
                            }
                        } else if let Some(arr) = node.as_array() {
                            for v in arr {
                                if let Some(found) = find_songs_browse_id(v) {
                                    return Some(found);
                                }
                            }
                        }
                        None
                    }

                    if let Some(songs_bid) = find_songs_browse_id(&data) {
                        let sbody = json!({
                            "context": {
                                "client": {
                                    "clientName": "WEB_REMIX",
                                    "clientVersion": "1.20241120.01.00",
                                    "hl": "es",
                                    "gl": "AR"
                                }
                            },
                            "browseId": songs_bid
                        });
                        if let Ok(sresp) = client
                            .post("https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")
                            .header("User-Agent", CHROME_UA)
                            .header("Origin", "https://music.youtube.com")
                            .timeout(std::time::Duration::from_secs(7))
                            .json(&sbody)
                            .send()
                            .await
                        {
                            if sresp.status().is_success() {
                                if let Ok(sdata) = sresp.json::<Value>().await {
                                    walk_tracks(&sdata, artist_name, limit, &mut seen, &mut items);
                                }
                            }
                        }
                    }

                    // También recoger canciones listadas directamente en la página principal del artista
                    if items.len() < limit {
                        walk_tracks(&data, artist_name, limit, &mut seen, &mut items);
                    }
                }
            }
        }
    }

    // 2. Completar hasta `limit` canciones buscando temas del artista en YouTube Music si faltan
    if items.len() < 15 && !artist_name.trim().is_empty() {
        let extra = search_yt_music_innertube(client, artist_name, limit).await;
        let target_lower = artist_name.to_lowercase();
        for it in extra {
            if items.len() >= limit {
                break;
            }
            let vid = it.get("videoId").and_then(|v| v.as_str()).unwrap_or("");
            let it_artist = it
                .get("artist")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            if !vid.is_empty()
                && (it_artist.contains(&target_lower) || target_lower.contains(&it_artist))
                && seen.insert(vid.to_string())
            {
                items.push(it);
            }
        }
    }

    items
}

#[derive(Deserialize)]
struct StreamQuery {
    refresh: Option<String>,
    title: Option<String>,
    artist: Option<String>,
}

#[derive(Deserialize)]
struct LocalFileQuery {
    path: String,
}

async fn serve_file_with_range(file_path: PathBuf, mime: &str, headers: &HeaderMap) -> Response {
    let mut file = match tokio::fs::File::open(&file_path).await {
        Ok(f) => f,
        Err(_) => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };
    let total_size = match file.metadata().await {
        Ok(m) => m.len(),
        Err(_) => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };

    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = range_hdr.strip_prefix("bytes=") {
            let first_range = spec.split(',').next().unwrap_or("").trim();
            let parts: Vec<&str> = first_range.split('-').collect();
            let start: u64 = parts.first().and_then(|s| s.parse().ok()).unwrap_or(0);
            let end: u64 = parts
                .get(1)
                .and_then(|s| if s.is_empty() { None } else { s.parse().ok() })
                .unwrap_or(total_size.saturating_sub(1))
                .min(total_size.saturating_sub(1));

            if start < total_size && end >= start {
                let len = end - start + 1;
                if file.seek(std::io::SeekFrom::Start(start)).await.is_ok() {
                    let limited = file.take(len);
                    let stream = ReaderStream::new(limited);
                    return Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_TYPE, mime)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, len.to_string())
                        .header(
                            header::CONTENT_RANGE,
                            format!("bytes {}-{}/{}", start, end, total_size),
                        )
                        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .body(Body::from_stream(stream))
                        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                }
            }
        }
    }

    let stream = ReaderStream::new(file);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total_size.to_string())
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn spawn_bg_cache_download(
    state: Arc<ProxySharedState>,
    video_id: String,
    stream_url: String,
    mime: String,
    user_agent: String,
    title: String,
    artist: String,
    delay_ms: u64,
) {
    {
        let mut active = match state.bg_downloads.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if active.contains(&video_id) {
            return;
        }
        active.insert(video_id.clone());
    }

    tokio::spawn(async move {
        if delay_ms > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        }
        let _ = fs::create_dir_all(&state.cache_dir);
        let ext = if mime.contains("webm") { "webm" } else { "mp3" };
        let final_name = format!("{}.{}", video_id, ext);
        let part_path = state.cache_dir.join(format!("{}.part", video_id));
        let final_path = state.cache_dir.join(&final_name);

        // Descarga paralela por chunks (4 x 1 MB) para evitar el throttling de googlevideo.com
        let mut written: u64 = 0;
        let mut ok = false;

        let total_len: Option<u64> = match state
            .http
            .get(&stream_url)
            .header("User-Agent", &user_agent)
            .header(header::RANGE, "bytes=0-0")
            .timeout(std::time::Duration::from_secs(4))
            .send()
            .await
        {
            Ok(probe) if probe.status().as_u16() == 206 => probe
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split('/').nth(1))
                .and_then(|t| t.parse::<u64>().ok()),
            _ => None,
        };

        if let Some(total) = total_len.filter(|&t| t > 1_048_576 && t < 100 * 1024 * 1024) {
            let chunk_size: u64 = 1_048_576; // 1 MB
            let sem = Arc::new(tokio::sync::Semaphore::new(4));
            let mut tasks = Vec::new();
            let mut start: u64 = 0;
            while start < total {
                let end = (start + chunk_size - 1).min(total - 1);
                let http = state.http.clone();
                let url = stream_url.clone();
                let ua = user_agent.clone();
                let permit_sem = Arc::clone(&sem);
                tasks.push(tokio::spawn(async move {
                    let _permit = permit_sem.acquire().await.ok()?;
                    let resp = http
                        .get(&url)
                        .header("User-Agent", &ua)
                        .header(header::RANGE, format!("bytes={}-{}", start, end))
                        .timeout(std::time::Duration::from_secs(12))
                        .send()
                        .await
                        .ok()?;
                    if !resp.status().is_success() {
                        return None;
                    }
                    let bytes = resp.bytes().await.ok()?.to_vec();
                    Some((start, bytes))
                }));
                start = end + 1;
            }

            let mut parts: Vec<(u64, Vec<u8>)> = Vec::with_capacity(tasks.len());
            let mut all_ok = true;
            for t in tasks {
                match t.await {
                    Ok(Some(pair)) => parts.push(pair),
                    _ => {
                        all_ok = false;
                        break;
                    }
                }
            }

            if all_ok {
                parts.sort_by_key(|p| p.0);
                if let Ok(mut out) = tokio::fs::File::create(&part_path).await {
                    let mut write_ok = true;
                    for (_, b) in parts {
                        if out.write_all(&b).await.is_err() {
                            write_ok = false;
                            break;
                        }
                        written += b.len() as u64;
                    }
                    let _ = out.flush().await;
                    drop(out);
                    ok = write_ok && written > 40_000;
                }
            }
        }

        // Fallback: descarga secuencial si no se pudo obtener tamaño o falló un chunk
        if !ok {
            written = 0;
            let res = state
                .http
                .get(&stream_url)
                .header("User-Agent", &user_agent)
                .send()
                .await;

            if let Ok(resp) = res {
                if resp.status().is_success() {
                    if let Ok(mut out) = tokio::fs::File::create(&part_path).await {
                        let mut stream = resp.bytes_stream();
                        let mut seq_ok = true;
                        while let Some(chunk) = stream.next().await {
                            match chunk {
                                Ok(bytes) => {
                                    if out.write_all(&bytes).await.is_err() {
                                        seq_ok = false;
                                        break;
                                    }
                                    written += bytes.len() as u64;
                                }
                                Err(_) => {
                                    seq_ok = false;
                                    break;
                                }
                            }
                        }
                        let _ = out.flush().await;
                        drop(out);
                        ok = seq_ok && written > 40_000;
                    }
                }
            }
        }

        if ok {
            if fs::rename(&part_path, &final_path).is_ok() {
                let mut idx = state.load_cache_index();
                idx.insert(
                    video_id.clone(),
                    CachedStreamEntry {
                        file_name: final_name,
                        mime_type: mime,
                        size: written,
                        last_played_at: ProxySharedState::now_ms(),
                        title,
                        artist,
                    },
                );
                state.save_cache_index(&idx);
                state.enforce_lru_limit();
            }
        } else {
            let _ = fs::remove_file(&part_path);
        }

        if let Ok(mut active) = state.bg_downloads.lock() {
            active.remove(&video_id);
        }
    });
}

async fn handle_stream_proxy(
    State(state): State<Arc<ProxySharedState>>,
    AxumPath(raw_vid): AxumPath<String>,
    Query(q): Query<StreamQuery>,
    headers: HeaderMap,
) -> Response {
    let vid: String = raw_vid
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    if vid.is_empty() {
        return (StatusCode::BAD_REQUEST, "Missing videoId").into_response();
    }
    let force_refresh = q.refresh.as_deref() == Some("1");

    if !force_refresh {
        if let Some((fp, meta)) = state.get_cached_file(&vid) {
            return serve_file_with_range(fp, &meta.mime_type, &headers).await;
        }
    }

    let incoming_range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string());

    // 1b. Si tenemos los primeros 256 KB en RAM (head_cache) y piden inicio (bytes=0-), responder en 0.1 ms
    if !force_refresh && incoming_range.as_deref() == Some("bytes=0-") {
        let head_hit = state
            .head_cache
            .lock()
            .ok()
            .and_then(|hc| hc.get(&vid).cloned());
        if let Some((bytes, mime, total_size)) = head_hit {
            if !bytes.is_empty() && total_size >= bytes.len() as u64 {
                if let Some(info) = state.resolve_fresh_stream_url(&vid, false).await {
                    spawn_bg_cache_download(
                        state.clone(),
                        vid.clone(),
                        info.url,
                        info.mime_type,
                        info.user_agent,
                        q.title.unwrap_or_default(),
                        q.artist.unwrap_or_default(),
                        80,
                    );
                }
                let end = bytes.len() - 1;
                return Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_TYPE, mime)
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::CONTENT_LENGTH, bytes.len().to_string())
                    .header(
                        header::CONTENT_RANGE,
                        format!("bytes 0-{}/{}", end, total_size),
                    )
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Body::from(bytes))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
        }
    }

    let mut info = match state.resolve_fresh_stream_url(&vid, force_refresh).await {
        Some(i) => i,
        None => return (StatusCode::BAD_GATEWAY, "Stream unavailable").into_response(),
    };
    // Pedir burst inicial de 512 KB cuando WebView2 solicita bytes=0- para evitar throttling de googlevideo.com
    let effective_range: Option<String> = match incoming_range.as_deref() {
        Some("bytes=0-") => Some("bytes=0-524287".to_string()),
        Some(r) => Some(r.to_string()),
        None => None,
    };

    let mut req = state.http.get(&info.url).header("User-Agent", &info.user_agent);
    if let Some(ref r) = effective_range {
        req = req.header(header::RANGE, r.as_str());
    }

    let mut up_res = match req.send().await {
        Ok(r) => r,
        Err(_) => return (StatusCode::BAD_GATEWAY, "Upstream error").into_response(),
    };

    // Si InnerTube devolvió 403/410, reintentar automáticamente con yt-dlp.exe
    if matches!(up_res.status().as_u16(), 403 | 404 | 410) {
        if let Some(fallback) = state.resolve_via_ytdlp(&vid).await {
            if let Ok(mut cache) = state.url_cache.lock() {
                cache.insert(vid.clone(), fallback.clone());
            }
            state.save_persisted_url_cache();
            info = fallback;
            let mut retry_req = state.http.get(&info.url).header("User-Agent", &info.user_agent);
            if let Some(ref r) = effective_range {
                retry_req = retry_req.header(header::RANGE, r.as_str());
            }
            if let Ok(r2) = retry_req.send().await {
                up_res = r2;
            }
        }
    }

    if up_res.status().is_success() || up_res.status().as_u16() == 206 {
        spawn_bg_cache_download(
            state.clone(),
            vid.clone(),
            info.url.clone(),
            info.mime_type.clone(),
            info.user_agent.clone(),
            q.title.unwrap_or_default(),
            q.artist.unwrap_or_default(),
            250,
        );
    }

    let status = StatusCode::from_u16(up_res.status().as_u16()).unwrap_or(StatusCode::OK);
    let mut builder = Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            up_res
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or(&info.mime_type),
        )
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");

    if let Some(cl) = up_res.headers().get(header::CONTENT_LENGTH) {
        builder = builder.header(header::CONTENT_LENGTH, cl);
    }
    if let Some(cr) = up_res.headers().get(header::CONTENT_RANGE) {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }

    builder
        .body(Body::from_stream(up_res.bytes_stream()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn handle_local_file(Query(q): Query<LocalFileQuery>, headers: HeaderMap) -> Response {
    let p = PathBuf::from(&q.path);
    if !p.exists() {
        return (StatusCode::NOT_FOUND, "File not found").into_response();
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "mp3" => "audio/mpeg",
        "webm" => "audio/webm",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => "application/octet-stream",
    };
    serve_file_with_range(p, mime, &headers).await
}

async fn handle_now_playing(State(state): State<Arc<ProxySharedState>>) -> impl IntoResponse {
    let np = state
        .now_playing
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    Json(np)
}

async fn handle_api_library(State(state): State<Arc<ProxySharedState>>) -> impl IntoResponse {
    let raw = fs::read_to_string(&state.library_file).unwrap_or_else(|_| "{}".to_string());
    let val: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    Json(val)
}

async fn handle_cover(
    State(state): State<Arc<ProxySharedState>>,
    AxumPath(name): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    let safe_name = std::path::Path::new(&name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let fp = state.covers_dir.join(safe_name);
    serve_file_with_range(fp, "image/jpeg", &headers).await
}

pub fn start_proxy_server(state: Arc<ProxySharedState>) {
    // Pre-calentar conexiones TLS/HTTP2 a YouTube y YouTube Music en segundo plano
    let warm_http = state.http.clone();
    tokio::spawn(async move {
        let _ = tokio::join!(
            warm_http
                .get("https://www.youtube.com/generate_204")
                .header("User-Agent", ANDROID_VR_UA)
                .send(),
            warm_http
                .get("https://music.youtube.com/generate_204")
                .header("User-Agent", CHROME_UA)
                .send()
        );
    });

    tokio::spawn(async move {
        let cors = CorsLayer::new()
            .allow_origin(Any)
            .allow_methods(Any)
            .allow_headers(Any);
        let app = Router::new()
            .route("/stream-proxy/:video_id", get(handle_stream_proxy))
            .route("/local-file", get(handle_local_file))
            .route("/api/now-playing", get(handle_now_playing))
            .route("/now-playing", get(handle_now_playing))
            .route("/status", get(handle_now_playing))
            .route("/api/library", get(handle_api_library))
            .route("/cover/:name", get(handle_cover))
            .layer(cors)
            .with_state(state);

        if let Ok(listener) = tokio::net::TcpListener::bind(("0.0.0.0", PROXY_PORT)).await {
            let _ = axum::serve(listener, app).await;
        }
    });
}
