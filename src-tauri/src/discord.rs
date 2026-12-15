use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const DISCORD_CLIENT_ID: &str = "463151177836658699";

#[derive(Default)]
pub struct DiscordState {
    #[cfg(windows)]
    pipe: Option<std::fs::File>,
    last_hash: String,
    last_attempt_ms: u64,
}

pub struct DiscordRpc {
    inner: Mutex<DiscordState>,
}

impl DiscordRpc {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(DiscordState::default()),
        }
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn encode_frame(op: u32, payload: &Value) -> Vec<u8> {
        let json_str = payload.to_string();
        let bytes = json_str.as_bytes();
        let mut buf = Vec::with_capacity(8 + bytes.len());
        buf.extend_from_slice(&op.to_le_bytes());
        buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        buf.extend_from_slice(bytes);
        buf
    }

    #[cfg(windows)]
    fn ensure_connected(st: &mut DiscordState) -> bool {
        if st.pipe.is_some() {
            return true;
        }
        let now = Self::now_ms();
        if now.saturating_sub(st.last_attempt_ms) < 5000 {
            return false;
        }
        st.last_attempt_ms = now;

        for idx in 0..=9 {
            let path = format!(r"\\.\pipe\discord-ipc-{}", idx);
            if let Ok(mut file) = std::fs::OpenOptions::new().read(true).write(true).open(&path) {
                let handshake = Self::encode_frame(
                    0,
                    &json!({ "v": 1, "client_id": DISCORD_CLIENT_ID }),
                );
                if file.write_all(&handshake).is_ok() {
                    let mut hdr = [0u8; 8];
                    if file.read_exact(&mut hdr).is_ok() {
                        let op = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
                        let len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
                        if op == 1 && len < 1024 * 1024 {
                            let mut body = vec![0u8; len];
                            let _ = file.read_exact(&mut body);
                            st.pipe = Some(file);
                            st.last_hash.clear();
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    pub fn update_activity(
        &self,
        track_id: &str,
        title: &str,
        artist: &str,
        playing: bool,
        current_time: u64,
        duration: u64,
        cover_url: &str,
    ) {
        #[cfg(windows)]
        {
            let mut st = match self.inner.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if title.trim().is_empty() {
                Self::clear_locked(&mut st);
                return;
            }
            if !Self::ensure_connected(&mut st) {
                return;
            }

            let details = if title.len() < 2 {
                format!("{} ", title)
            } else {
                title.chars().take(128).collect()
            };
            let state_text: String = if playing {
                format!("de {}", artist).chars().take(128).collect()
            } else {
                format!("⏸ En pausa — {}", artist).chars().take(128).collect()
            };

            let hash = format!(
                "{}|{}|{}|{}|{}|{}",
                track_id,
                playing,
                details,
                state_text,
                cover_url,
                duration.saturating_sub(current_time) / 4
            );
            if hash == st.last_hash {
                return;
            }
            st.last_hash = hash;

            let mut assets = json!({
                "large_text": "SSpotify",
                "small_text": if playing { "Reproduciendo en SSpotify" } else { "En pausa" }
            });
            if cover_url.starts_with("http://") || cover_url.starts_with("https://") {
                assets["large_image"] = json!(cover_url);
            }

            let mut activity = json!({
                "name": "SSpotify",
                "type": 2,
                "details": details,
                "state": state_text,
                "assets": assets,
                "instance": false
            });

            if playing && duration > 0 {
                let now_ms = Self::now_ms();
                let start_ms = now_ms.saturating_sub(current_time * 1000);
                let end_ms = start_ms + duration.max(1) * 1000;
                activity["timestamps"] = json!({ "start": start_ms, "end": end_ms });
            }

            let frame = Self::encode_frame(
                1,
                &json!({
                    "cmd": "SET_ACTIVITY",
                    "args": {
                        "pid": std::process::id(),
                        "activity": activity
                    },
                    "nonce": format!("sspotify_{}", Self::now_ms())
                }),
            );

            if let Some(ref mut pipe) = st.pipe {
                if pipe.write_all(&frame).is_err() {
                    st.pipe = None;
                    st.last_hash.clear();
                    return;
                }
                let mut hdr = [0u8; 8];
                if pipe.read_exact(&mut hdr).is_ok() {
                    let len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
                    if len < 1024 * 1024 {
                        let mut body = vec![0u8; len];
                        let _ = pipe.read_exact(&mut body);
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    fn clear_locked(st: &mut DiscordState) {
        st.last_hash.clear();
        if let Some(ref mut pipe) = st.pipe {
            let frame = Self::encode_frame(
                1,
                &json!({
                    "cmd": "SET_ACTIVITY",
                    "args": { "pid": std::process::id(), "activity": Value::Null },
                    "nonce": format!("sspotify_clear_{}", Self::now_ms())
                }),
            );
            let _ = pipe.write_all(&frame);
        }
    }
}
