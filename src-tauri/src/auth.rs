use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_SUPABASE_URL: &str = "https://jtfzycddaaobzasnsgbl.supabase.co";
pub const DEFAULT_SUPABASE_ANON_KEY: &str = "sb_publishable_HSxpavA4WXjfY1ooc3pcgA_2LNDTgLg";

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct CloudAuthState {
    pub supabase_url: String,
    pub supabase_anon_key: String,
    pub access_token: String,
    pub refresh_token: String,
    pub user_id: String,
    pub email: String,
    pub expires_at: u64,
}

pub struct CloudAuth {
    session_file: PathBuf,
    http: reqwest::Client,
    state: Mutex<CloudAuthState>,
}

impl CloudAuth {
    fn now_sec() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }

    pub fn new(data_dir: PathBuf, http: reqwest::Client) -> Self {
        let session_file = data_dir.join("auth_session.json");
        let mut loaded: CloudAuthState = fs::read_to_string(&session_file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        if loaded.supabase_url.trim().is_empty() {
            loaded.supabase_url = DEFAULT_SUPABASE_URL.to_string();
        }
        if loaded.supabase_anon_key.trim().is_empty() {
            loaded.supabase_anon_key = DEFAULT_SUPABASE_ANON_KEY.to_string();
        }
        Self {
            session_file,
            http,
            state: Mutex::new(loaded),
        }
    }

    fn save(&self, st: &CloudAuthState) {
        if let Some(parent) = self.session_file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(s) = serde_json::to_string_pretty(st) {
            let _ = fs::write(&self.session_file, s);
        }
    }

    fn snapshot(&self) -> CloudAuthState {
        self.state.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn public_status(&self) -> Value {
        let st = self.snapshot();
        let configured = !st.supabase_url.trim().is_empty() && !st.supabase_anon_key.trim().is_empty();
        let logged_in = configured && !st.access_token.is_empty() && !st.user_id.is_empty();
        json!({
            "configured": configured,
            "loggedIn": logged_in,
            "supabaseUrl": st.supabase_url,
            "email": st.email,
            "userId": st.user_id
        })
    }

    pub fn configure(&self, url: String, anon_key: String) -> Value {
        let clean_url = url.trim().trim_end_matches('/').to_string();
        let clean_key = anon_key.trim().to_string();
        if let Ok(mut g) = self.state.lock() {
            g.supabase_url = clean_url;
            g.supabase_anon_key = clean_key;
            self.save(&g);
        }
        json!({ "ok": true, "status": self.public_status() })
    }

    fn apply_auth_response(&self, data: &Value) -> Result<(), String> {
        let access_token = data
            .get("access_token")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let refresh_token = data
            .get("refresh_token")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let expires_in = data.get("expires_in").and_then(|v| v.as_u64()).unwrap_or(3600);
        let user = data.get("user").cloned().unwrap_or(json!({}));
        let user_id = user
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let email = user
            .get("email")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        if access_token.is_empty() || user_id.is_empty() {
            return Err("Respuesta de autenticación incompleta".to_string());
        }

        if let Ok(mut g) = self.state.lock() {
            g.access_token = access_token;
            if !refresh_token.is_empty() {
                g.refresh_token = refresh_token;
            }
            g.user_id = user_id;
            if !email.is_empty() {
                g.email = email;
            }
            g.expires_at = Self::now_sec() + expires_in.saturating_sub(60);
            self.save(&g);
        }
        Ok(())
    }

    async fn ensure_fresh_token(&self) -> Result<CloudAuthState, String> {
        let st = self.snapshot();
        if st.supabase_url.is_empty() || st.supabase_anon_key.is_empty() {
            return Err("Configurá primero la URL y Anon Key de Supabase".to_string());
        }
        if st.access_token.is_empty() || st.user_id.is_empty() {
            return Err("No hay sesión iniciada".to_string());
        }
        if Self::now_sec() < st.expires_at {
            return Ok(st);
        }
        if st.refresh_token.is_empty() {
            return Err("Sesión expirada. Volvé a iniciar sesión.".to_string());
        }

        let url = format!("{}/auth/v1/token?grant_type=refresh_token", st.supabase_url);
        let resp = self
            .http
            .post(&url)
            .header("apikey", &st.supabase_anon_key)
            .header("Content-Type", "application/json")
            .json(&json!({ "refresh_token": st.refresh_token }))
            .send()
            .await
            .map_err(|e| format!("Error de red: {}", e))?;

        if !resp.status().is_success() {
            return Err("No se pudo renovar la sesión. Volvé a iniciar sesión.".to_string());
        }
        let data: Value = resp
            .json()
            .await
            .map_err(|e| format!("Error leyendo sesión: {}", e))?;
        self.apply_auth_response(&data)?;
        Ok(self.snapshot())
    }

    pub async fn signup(&self, email: String, password: String, username: String) -> Value {
        let st = self.snapshot();
        if st.supabase_url.is_empty() || st.supabase_anon_key.is_empty() {
            return json!({ "ok": false, "error": "Configurá primero la URL y Anon Key de Supabase" });
        }
        let url = format!("{}/auth/v1/signup", st.supabase_url);
        let body = json!({
            "email": email.trim(),
            "password": password,
            "data": { "username": username.trim() }
        });
        let resp = match self
            .http
            .post(&url)
            .header("apikey", &st.supabase_anon_key)
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return json!({ "ok": false, "error": format!("Error de red: {}", e) }),
        };

        let status = resp.status();
        let data: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = data
                .get("msg")
                .or_else(|| data.get("error_description"))
                .or_else(|| data.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("No se pudo crear la cuenta");
            return json!({ "ok": false, "error": msg });
        }

        if data.get("access_token").is_some() {
            if let Err(e) = self.apply_auth_response(&data) {
                return json!({ "ok": false, "error": e });
            }
            return json!({
                "ok": true,
                "needsEmailConfirm": false,
                "status": self.public_status()
            });
        }

        json!({
            "ok": true,
            "needsEmailConfirm": true,
            "message": "Cuenta creada. Revisá tu email para confirmarla y luego iniciá sesión.",
            "status": self.public_status()
        })
    }

    pub async fn login(&self, email: String, password: String) -> Value {
        let st = self.snapshot();
        if st.supabase_url.is_empty() || st.supabase_anon_key.is_empty() {
            return json!({ "ok": false, "error": "Configurá primero la URL y Anon Key de Supabase" });
        }
        let url = format!("{}/auth/v1/token?grant_type=password", st.supabase_url);
        let resp = match self
            .http
            .post(&url)
            .header("apikey", &st.supabase_anon_key)
            .header("Content-Type", "application/json")
            .json(&json!({ "email": email.trim(), "password": password }))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return json!({ "ok": false, "error": format!("Error de red: {}", e) }),
        };

        let status = resp.status();
        let data: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = data
                .get("error_description")
                .or_else(|| data.get("msg"))
                .or_else(|| data.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("Email o contraseña incorrectos");
            return json!({ "ok": false, "error": msg });
        }

        if let Err(e) = self.apply_auth_response(&data) {
            return json!({ "ok": false, "error": e });
        }
        json!({ "ok": true, "status": self.public_status() })
    }

    pub async fn logout(&self) -> Value {
        let st = self.snapshot();
        if !st.supabase_url.is_empty() && !st.supabase_anon_key.is_empty() && !st.access_token.is_empty() {
            let url = format!("{}/auth/v1/logout", st.supabase_url);
            let _ = self
                .http
                .post(&url)
                .header("apikey", &st.supabase_anon_key)
                .header("Authorization", format!("Bearer {}", st.access_token))
                .send()
                .await;
        }
        if let Ok(mut g) = self.state.lock() {
            g.access_token.clear();
            g.refresh_token.clear();
            g.user_id.clear();
            g.email.clear();
            g.expires_at = 0;
            self.save(&g);
        }
        json!({ "ok": true, "status": self.public_status() })
    }

    pub async fn sync_push(&self, library_json: Value, theme: String, recent_json: Value) -> Value {
        let st = match self.ensure_fresh_token().await {
            Ok(s) => s,
            Err(e) => return json!({ "ok": false, "error": e }),
        };

        // Limpiar filePath locales antes de subir (cada PC/celu tiene sus propias rutas offline)
        let mut clean_lib = library_json;
        if let Some(tracks) = clean_lib.get_mut("tracks").and_then(|v| v.as_array_mut()) {
            for t in tracks.iter_mut() {
                if let Some(obj) = t.as_object_mut() {
                    obj.insert("filePath".to_string(), json!(""));
                    obj.insert("storageMode".to_string(), json!("stream"));
                }
            }
        }

        let url = format!("{}/rest/v1/user_libraries?on_conflict=user_id", st.supabase_url);
        let payload = json!({
            "user_id": st.user_id,
            "library_json": clean_lib,
            "theme": theme,
            "recent_json": recent_json,
            "updated_at": chrono_like_iso()
        });

        let resp = match self
            .http
            .post(&url)
            .header("apikey", &st.supabase_anon_key)
            .header("Authorization", format!("Bearer {}", st.access_token))
            .header("Content-Type", "application/json")
            .header("Prefer", "resolution=merge-duplicates")
            .json(&payload)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return json!({ "ok": false, "error": format!("Error de red: {}", e) }),
        };

        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return json!({ "ok": false, "error": format!("Error al subir: {}", txt) });
        }

        json!({ "ok": true })
    }

    pub async fn sync_pull(&self) -> Value {
        let st = match self.ensure_fresh_token().await {
            Ok(s) => s,
            Err(e) => return json!({ "ok": false, "error": e }),
        };
        let url = format!(
            "{}/rest/v1/user_libraries?user_id=eq.{}&select=library_json,theme,recent_json,updated_at",
            st.supabase_url, st.user_id
        );
        let resp = match self
            .http
            .get(&url)
            .header("apikey", &st.supabase_anon_key)
            .header("Authorization", format!("Bearer {}", st.access_token))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return json!({ "ok": false, "error": format!("Error de red: {}", e) }),
        };
        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return json!({ "ok": false, "error": format!("Error al descargar: {}", txt) });
        }
        let rows: Value = resp.json().await.unwrap_or_else(|_| json!([]));
        let row = rows.as_array().and_then(|a| a.first()).cloned();
        match row {
            Some(r) => json!({ "ok": true, "found": true, "data": r }),
            None => json!({ "ok": true, "found": false }),
        }
    }

    pub async fn oauth_login(&self, provider: String) -> Value {
        let prov = provider.trim().to_lowercase();
        if prov != "google" {
            return json!({ "ok": false, "error": "Proveedor no soportado" });
        }

        let st = self.snapshot();
        if st.supabase_url.is_empty() || st.supabase_anon_key.is_empty() {
            return json!({ "ok": false, "error": "Configurá primero el servidor Supabase" });
        }

        let port: u16 = 4851;
        let redirect_url = format!("http://127.0.0.1:{}/auth/callback", port);
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(l) => l,
            Err(e) => {
                return json!({
                    "ok": false,
                    "error": format!("No se pudo abrir el puerto local {}: {}", port, e)
                })
            }
        };

        let auth_url = format!(
            "{}/auth/v1/authorize?provider={}&redirect_to={}&prompt=select_account",
            st.supabase_url, prov, redirect_url
        );

        #[cfg(target_os = "windows")]
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", &auth_url])
            .spawn();
        #[cfg(not(target_os = "windows"))]
        let _ = std::process::Command::new("xdg-open").arg(&auth_url).spawn();

        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(180);

        loop {
            let accept_res = tokio::time::timeout_at(deadline, listener.accept()).await;
            let (mut sock, _) = match accept_res {
                Ok(Ok(pair)) => pair,
                Ok(Err(e)) => return json!({ "ok": false, "error": format!("Error OAuth: {}", e) }),
                Err(_) => return json!({ "ok": false, "error": "Tiempo de espera agotado al iniciar sesión" }),
            };

            let mut raw = Vec::new();
            let mut tmp = [0u8; 4096];
            let mut expected_total: Option<usize> = None;
            loop {
                let n = match tokio::time::timeout(std::time::Duration::from_secs(5), sock.read(&mut tmp)).await {
                    Ok(Ok(n)) if n > 0 => n,
                    _ => break,
                };
                raw.extend_from_slice(&tmp[..n]);
                if expected_total.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        let hdr_end = pos + 4;
                        let hdr_str = String::from_utf8_lossy(&raw[..pos]);
                        let content_len = hdr_str
                            .lines()
                            .find_map(|line| {
                                let lower = line.to_ascii_lowercase();
                                lower
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        expected_total = Some(hdr_end + content_len);
                    }
                }
                if let Some(total) = expected_total {
                    if raw.len() >= total {
                        break;
                    }
                }
                if raw.len() > 65536 {
                    break;
                }
            }
            if raw.is_empty() {
                continue;
            }
            let req = String::from_utf8_lossy(&raw).to_string();
            let first_line = req.lines().next().unwrap_or("");

            if first_line.starts_with("GET /auth/callback") {
                let html = r#"<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Flux Auth</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0b0f;color:#fff;font-family:system-ui,sans-serif}
.card{background:#16161d;border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:28px 34px;text-align:center;max-width:360px}
h2{margin:0 0 8px;font-size:20px}p{margin:0;color:rgba(255,255,255,.7);font-size:14px}</style></head>
<body><div class="card"><h2 id="t">Conectando con Flux...</h2><p id="m">Esperá un segundo.</p></div>
<script>
const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
const q = new URLSearchParams(location.search);
const err = hash.get('error_description') || q.get('error_description') || hash.get('error') || q.get('error');
const payload = {
  access_token: hash.get('access_token') || q.get('access_token') || '',
  refresh_token: hash.get('refresh_token') || q.get('refresh_token') || '',
  expires_in: Number(hash.get('expires_in') || q.get('expires_in') || 3600),
  code: q.get('code') || '',
  error: err || ''
};
fetch('/auth/callback/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload)
}).then(r => r.json()).then(d => {
  if (d && d.ok) {
    document.getElementById('t').textContent = 'Listo!';
    document.getElementById('m').textContent = 'Ya podés cerrar esta pestaña y volver a Flux.';
  } else {
    document.getElementById('t').textContent = 'No se pudo iniciar sesión';
    document.getElementById('m').textContent = (d && d.error) || 'Cerrá esta pestaña e intentá de nuevo.';
  }
}).catch(() => {
  document.getElementById('t').textContent = 'Error de conexión';
  document.getElementById('m').textContent = 'Volvé a Flux e intentá de nuevo.';
});
</script></body></html>"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    html.len(),
                    html
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                continue;
            }

            if first_line.starts_with("POST /auth/callback/token") {
                let body = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: Value = serde_json::from_str(body).unwrap_or_else(|_| json!({}));
                let err_str = parsed.get("error").and_then(|v| v.as_str()).unwrap_or("");
                if !err_str.is_empty() {
                    let out = json!({ "ok": false, "error": err_str });
                    let out_s = out.to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        out_s.len(),
                        out_s
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    return out;
                }

                let access_token = parsed
                    .get("access_token")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let refresh_token = parsed
                    .get("refresh_token")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let expires_in = parsed.get("expires_in").and_then(|v| v.as_u64()).unwrap_or(3600);

                let code = parsed.get("code").and_then(|v| v.as_str()).unwrap_or("");
                if access_token.is_empty() {
                    let msg = if !code.is_empty() {
                        "Supabase devolvió un código PKCE (?code=...). Verificá en Supabase -> Authentication -> URL Configuration que esté http://127.0.0.1:4851/auth/callback y usá flujo implícito.".to_string()
                    } else {
                        "No se recibió el token de acceso. Verificá que http://127.0.0.1:4851/auth/callback esté en Redirect URLs de Supabase.".to_string()
                    };
                    let out = json!({ "ok": false, "error": msg });
                    let out_s = out.to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        out_s.len(),
                        out_s
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    return out;
                }

                let user_url = format!("{}/auth/v1/user", st.supabase_url);
                let user_resp = self
                    .http
                    .get(&user_url)
                    .header("apikey", &st.supabase_anon_key)
                    .header("Authorization", format!("Bearer {}", access_token))
                    .send()
                    .await;

                let user_json: Value = match user_resp {
                    Ok(r) if r.status().is_success() => r.json().await.unwrap_or_else(|_| json!({})),
                    _ => {
                        let out = json!({ "ok": false, "error": "No se pudo validar el usuario en Supabase" });
                        let out_s = out.to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            out_s.len(),
                            out_s
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                        return out;
                    }
                };

                let combined = json!({
                    "access_token": access_token,
                    "refresh_token": refresh_token,
                    "expires_in": expires_in,
                    "user": user_json
                });

                let result = match self.apply_auth_response(&combined) {
                    Ok(()) => json!({ "ok": true, "status": self.public_status() }),
                    Err(e) => json!({ "ok": false, "error": e }),
                };
                let out_s = result.to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    out_s.len(),
                    out_s
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                return result;
            }

            let _ = sock
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
        }
    }
}

fn chrono_like_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Supabase Postgres acepta formato epoch? No, ISO-8601. Sin agregar chrono, dejamos cálculo simple UTC.
    let days = secs / 86400;
    let rem = secs % 86400;
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let s = rem % 60;
    let (y, mo, d) = days_to_ymd(days as i64);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", y, mo, d, h, m, s)
}

fn days_to_ymd(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}
