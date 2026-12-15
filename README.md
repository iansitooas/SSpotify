# Flux v2.2 (Tauri v2 + Rust & Android)

**Pure speed, pure sound.** Reproductor de música en **streaming instantáneo** con interfaz estilo **Liner**, backend nativo en **Rust** (~45 MB de RAM, binario de ~8.6 MB), caché automática LRU de 3 GB, opción **offline** por canción o playlist, playlists de Spotify/YouTube sin límite de 100 canciones, teclas multimedia globales, System Tray, letras sincronizadas, Jam en vivo y **Discord Rich Presence** nativo.

---

## Instalación en 1 clic (Recomendada)

Si solo quieres usar **SSpotify** sin instalar nada manualmente:

- **Windows (PC):** descarga y ejecuta [`SSpotify-Setup.exe`](https://github.com/iansitooas/SSpotify/releases/latest/download/SSpotify-Setup.exe) (incluye `yt-dlp.exe` y `ffmpeg.exe`).
- **Android (Celular):** descarga e instala [`SSpotify.apk`](https://github.com/iansitooas/SSpotify/releases/latest/download/SSpotify.apk).
- **Portal de descargas:** https://iansitooas.github.io/SSpotify-App/

---

## Setup automático desde código fuente (`setup.bat`)

Si clonaste o descargaste el repositorio, solo haz **doble clic en [`setup.bat`](setup.bat)** (o ejecuta `powershell -ExecutionPolicy Bypass -File setup.ps1`).

El instalador automático detecta e instala por ti todas las dependencias que falten:
1. **Microsoft Edge WebView2 Runtime**
2. **`bin/yt-dlp.exe`** y **`bin/ffmpeg.exe`** (descarga automática de las últimas versiones oficiales)
3. **Rust / Cargo (`rustup`)** y **Visual Studio C++ Build Tools** (vía `winget`)
4. Sincroniza el frontend en `tauri-dist/`, compila `src-tauri/target/release/sspotify.exe` y crea el acceso directo en tu Escritorio y Menú Inicio.

### Comandos rápidos (CLI)
```powershell
# Menú interactivo (1-clic, compilar o solo dependencias)
.\setup.bat

# Solo instalar dependencias (yt-dlp, ffmpeg, Rust, WebView2)
.\setup.bat -DepsOnly

# Instalar dependencias + compilar en Release + abrir SSpotify
.\setup.bat -Build

# Descargar y ejecutar el instalador oficial SSpotify-Setup.exe
.\setup.bat -DownloadOnly
```

---

## Estructura del proyecto

- `setup.bat` / `setup.ps1` — Instalador automático de dependencias y compilación.
- `src-tauri/` — Backend nativo en **Rust** (Tauri v2, proxy HTTP Range en Axum, caché LRU 3 GB, búsqueda YouTube Music InnerTube, Discord Rich Presence IPC).
- `index.html`, `styles.css`, `renderer.js`, `tauri-bridge.js` — Interfaz estilo Liner y puente nativo con Tauri.
- `mobile/` — App de **Android** (WebView nativo + servicio multimedia + OTA).
- `.github/workflows/build-apk.yml` — Compilación automática en GitHub Actions de `SSpotify-Setup.exe` (Windows Tauri NSIS) y `SSpotify.apk` (Android) en cada push a `main`.
