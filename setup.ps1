param(
  [switch]$DownloadOnly,
  [switch]$Build,
  [switch]$DepsOnly,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

function Write-Title($text) {
  Write-Host ""
  Write-Host "============================================================" -ForegroundColor DarkGreen
  Write-Host "  $text" -ForegroundColor Green
  Write-Host "============================================================" -ForegroundColor DarkGreen
}

function Write-Step($text) {
  Write-Host "[+] $text" -ForegroundColor Cyan
}

function Write-Ok($text) {
  Write-Host "[OK] $text" -ForegroundColor Green
}

function Write-Warn($text) {
  Write-Host "[!] $text" -ForegroundColor Yellow
}

function Ensure-Winget {
  if (Get-Command winget -ErrorAction SilentlyContinue) { return $true }
  Write-Warn "No se encontro 'winget' en Windows. Si falta alguna herramienta, instalala manualmente."
  return $false
}

function Ensure-WebView2 {
  Write-Step "Verificando Microsoft Edge WebView2 Runtime..."
  $regPaths = @(
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
    "HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
  )
  $found = $false
  foreach ($p in $regPaths) {
    if (Test-Path $p) { $found = $true; break }
  }
  if ($found) {
    Write-Ok "WebView2 Runtime ya esta instalado."
    return
  }
  if (Ensure-Winget) {
    Write-Step "Instalando WebView2 Runtime con winget..."
    winget install --id Microsoft.EdgeWebView2Runtime -e --silent --accept-package-agreements --accept-source-agreements
    Write-Ok "WebView2 Runtime instalado."
  }
}

function Ensure-Binaries {
  $binDir = Join-Path $RepoRoot "bin"
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null

  $ytdlp = Join-Path $binDir "yt-dlp.exe"
  if (-not (Test-Path $ytdlp)) {
    Write-Step "Descargando yt-dlp.exe..."
    Invoke-WebRequest -Uri "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" -OutFile $ytdlp -UseBasicParsing
    Write-Ok "yt-dlp.exe descargado en bin\yt-dlp.exe"
  } else {
    Write-Ok "yt-dlp.exe ya existe en bin\"
  }

  $ffmpeg = Join-Path $binDir "ffmpeg.exe"
  if (-not (Test-Path $ffmpeg)) {
    Write-Step "Descargando ffmpeg.exe (esto puede tardar unos segundos)..."
    $zipPath = Join-Path $env:TEMP "sspotify-ffmpeg.zip"
    $extractDir = Join-Path $env:TEMP "sspotify-ffmpeg-tmp"
    if (Test-Path $extractDir) { Remove-Item -Recurse -Force $extractDir }
    Invoke-WebRequest -Uri "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip" -OutFile $zipPath -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $ffFile = Get-ChildItem -Path $extractDir -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
    if (-not $ffFile) { throw "No se encontro ffmpeg.exe dentro del archivo descargado." }
    Copy-Item -Force $ffFile.FullName $ffmpeg
    Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force $extractDir -ErrorAction SilentlyContinue
    Write-Ok "ffmpeg.exe descargado en bin\ffmpeg.exe"
  } else {
    Write-Ok "ffmpeg.exe ya existe en bin\"
  }
}

function Ensure-Rust {
  Write-Step "Verificando Rust y Cargo..."
  $cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
  if ((Test-Path $cargoBin) -and ($env:Path -notlike "*$cargoBin*")) {
    $env:Path = "$cargoBin;$env:Path"
  }
  if (Get-Command cargo -ErrorAction SilentlyContinue) {
    $ver = cargo --version
    Write-Ok "Rust disponible ($ver)."
    return
  }
  if (Ensure-Winget) {
    Write-Step "Instalando Rust (rustup) con winget..."
    winget install --id Rustlang.Rustup -e --silent --accept-package-agreements --accept-source-agreements
    if (Test-Path $cargoBin) { $env:Path = "$cargoBin;$env:Path" }
    if (Get-Command cargo -ErrorAction SilentlyContinue) {
      Write-Ok "Rust instalado correctamente."
      return
    }
  }
  throw "No se pudo instalar Rust automaticamente. Instalalo desde https://rustup.rs y vuelve a ejecutar setup.bat."
}

function Ensure-BuildTools {
  Write-Step "Verificando Visual Studio C++ Build Tools..."
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  $hasCpp = $false
  if (Test-Path $vswhere) {
    $inst = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($inst) { $hasCpp = $true }
  }
  if ($hasCpp) {
    Write-Ok "Visual Studio C++ Build Tools detectado."
    return
  }
  if (Ensure-Winget) {
    Write-Step "Instalando Visual Studio C++ Build Tools (puede tardar varios minutos)..."
    winget install --id Microsoft.VisualStudio.2022.BuildTools -e --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended" --accept-package-agreements --accept-source-agreements
    Write-Ok "Visual Studio C++ Build Tools instalado."
  } else {
    Write-Warn "Instala 'Desktop development with C++' de Visual Studio Build Tools para compilar en Rust."
  }
}

function Sync-Frontend {
  Write-Step "Preparando archivos de interfaz en tauri-dist\..."
  $distAssets = Join-Path $RepoRoot "tauri-dist\assets"
  New-Item -ItemType Directory -Force -Path $distAssets | Out-Null
  Copy-Item -Force (Join-Path $RepoRoot "index.html") (Join-Path $RepoRoot "tauri-dist\")
  Copy-Item -Force (Join-Path $RepoRoot "styles.css") (Join-Path $RepoRoot "tauri-dist\")
  Copy-Item -Force (Join-Path $RepoRoot "renderer.js") (Join-Path $RepoRoot "tauri-dist\")
  Copy-Item -Force (Join-Path $RepoRoot "tauri-bridge.js") (Join-Path $RepoRoot "tauri-dist\")
  if (Test-Path (Join-Path $RepoRoot "assets\icon.png")) {
    Copy-Item -Force (Join-Path $RepoRoot "assets\icon.png") $distAssets
  }
  Write-Ok "Frontend sincronizado."
}

function Create-Shortcuts($targetExe) {
  Write-Step "Creando accesos directos en Escritorio y Menu Inicio..."
  $iconPath = Join-Path $RepoRoot "assets\icon.ico"
  $wsh = New-Object -ComObject WScript.Shell
  $paths = @(
    (Join-Path $env:USERPROFILE "Desktop\SSpotify.lnk"),
    (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\SSpotify.lnk")
  )
  foreach ($lnk in $paths) {
    $sc = $wsh.CreateShortcut($lnk)
    $sc.TargetPath = $targetExe
    $sc.WorkingDirectory = $RepoRoot
    if (Test-Path $iconPath) { $sc.IconLocation = $iconPath }
    $sc.Save()
  }
  Write-Ok "Accesos directos creados."
}

function Install-FromRelease {
  Write-Step "Descargando el instalador oficial SSpotify-Setup.exe..."
  $outExe = Join-Path $env:TEMP "SSpotify-Setup.exe"
  $urls = @(
    "https://github.com/iansitooas/SSpotify-App/releases/latest/download/SSpotify-Setup.exe",
    "https://github.com/iansitooas/SSpotify/releases/latest/download/SSpotify-Setup.exe"
  )
  $downloaded = $false
  foreach ($u in $urls) {
    try {
      Invoke-WebRequest -Uri $u -OutFile $outExe -UseBasicParsing
      if ((Test-Path $outExe) -and ((Get-Item $outExe).Length -gt 1MB)) {
        $downloaded = $true
        break
      }
    } catch {
      continue
    }
  }
  if (-not $downloaded) {
    throw "No se pudo descargar SSpotify-Setup.exe automaticamente (el repo puede ser privado). Usa la opcion [2] para compilar desde codigo fuente."
  }
  Write-Ok "Descargado en $outExe"
  Write-Step "Iniciando instalador SSpotify-Setup.exe..."
  Start-Process -FilePath $outExe
}

function Build-FromSource {
  Ensure-WebView2
  Ensure-Binaries
  Ensure-Rust
  Ensure-BuildTools
  Sync-Frontend

  Write-Step "Compilando SSpotify en modo Release (Tauri v2 + Rust)..."
  Get-Process sspotify -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 300
  Push-Location (Join-Path $RepoRoot "src-tauri")
  try {
    cargo build --release
    if ($LASTEXITCODE -ne 0) { throw "Fallo la compilacion de Rust (cargo build --release)." }
  } finally {
    Pop-Location
  }

  $exe = Join-Path $RepoRoot "src-tauri\target\release\sspotify.exe"
  if (-not (Test-Path $exe)) { throw "No se encontro el ejecutable compilado en $exe" }
  Write-Ok "Compilacion completada: $exe"
  Create-Shortcuts $exe

  if (-not $NoLaunch) {
    Write-Step "Abriendo SSpotify..."
    Start-Process -FilePath $exe -WorkingDirectory $RepoRoot
  }
}

Write-Title "SSpotify v2.0 — Setup Automatico (Tauri v2 + Rust)"

if ($DownloadOnly) {
  Install-FromRelease
  exit 0
}
if ($DepsOnly) {
  Ensure-WebView2
  Ensure-Binaries
  Ensure-Rust
  Ensure-BuildTools
  Sync-Frontend
  Write-Ok "Todas las dependencias fueron instaladas correctamente."
  exit 0
}
if ($Build) {
  Build-FromSource
  exit 0
}

Write-Host ""
Write-Host "Elige como quieres instalar SSpotify:" -ForegroundColor White
Write-Host "  [1] Instalacion Rapida (Descargar SSpotify-Setup.exe 1-clic)" -ForegroundColor Green
Write-Host "  [2] Instalar dependencias y compilar desde codigo fuente (Tauri + Rust)" -ForegroundColor Cyan
Write-Host "  [3] Solo instalar dependencias (yt-dlp, ffmpeg, Rust, WebView2)" -ForegroundColor Gray
Write-Host ""
$choice = Read-Host "Opcion [1/2/3] (Enter = 2)"
if ([string]::IsNullOrWhiteSpace($choice)) { $choice = "2" }

switch ($choice.Trim()) {
  "1" { Install-FromRelease }
  "2" { Build-FromSource }
  "3" {
    Ensure-WebView2
    Ensure-Binaries
    Ensure-Rust
    Ensure-BuildTools
    Sync-Frontend
    Write-Ok "Todas las dependencias estan listas."
  }
  default {
    Write-Warn "Opcion no valida. Ejecutando compilacion completa..."
    Build-FromSource
  }
}

Write-Host ""
Write-Ok "Proceso finalizado."
pause
