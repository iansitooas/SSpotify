package com.sspotify.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Base64;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class MainActivity extends AppCompatActivity {
    private static final String DEFAULT_VERSION = "1.5.23";
    private static final String PREFS_NAME = "SSpotifyOta";
    private static final String DRIVE_PREFS_NAME = "SSpotifyDriveAuth";
    private static final String KEY_OTA_VERSION = "current_ota_version";
    private static final String GITHUB_PKG_URL = "https://iansitooas.github.io/SSpotify-App/ota/version.json";
    private static final String GITHUB_INDEX_URL = "https://iansitooas.github.io/SSpotify-App/ota/mobile.html";

    // Google Drive OAuth 2.0 Oficial
    private static final String GOOGLE_CLIENT_ID = "202264815644.apps.googleusercontent.com";
    private static final String GOOGLE_CLIENT_SECRET = "X4Z3ca8xfWDb1Voo-F9a7ZxJ";
    private static final String GOOGLE_REDIRECT_URI = "http://127.0.0.1:53218/";
    private static final String KEY_DRIVE_EMAIL = "drive_verified_email";
    private static final String KEY_DRIVE_TOKEN = "drive_access_token";
    private static final String KEY_DRIVE_REFRESH_TOKEN = "drive_refresh_token";
    private static final String KEY_DRIVE_TOKEN_EXPIRY = "drive_token_expiry";
    private static final String KEY_STORAGE_MODE = "drive_storage_mode";
    private static final String KEY_DRIVE_FOLDER_ID = "drive_folder_id";

    private WebView webView;
    private ScheduledExecutorService otaScheduler;
    private static volatile MainActivity activeInstance;
    private volatile File pendingApkFile = null;
    private volatile String pendingApkVersion = "";
    private volatile boolean apkDownloadInProgress = false;
    private volatile long activeNativePlaySeq = 0L;
    private final Map<String, float[]> loudnessParamCache = new ConcurrentHashMap<>();

    public static void dispatchMediaActionToWeb(final String action, final long value) {
        MainActivity inst = activeInstance;
        if (inst == null || inst.webView == null) return;
        inst.runOnUiThread(() -> {
            if (inst.webView == null) return;
            String safeAction = action.replace("'", "");
            String js = "if (window.__sspotifyMediaAction) window.__sspotifyMediaAction('" + safeAction + "', " + value + ");";
            inst.webView.evaluateJavascript(js, null);
        });
    }

    public static void dispatchPlaybackStateToWeb(final long seq, final boolean isPlaying, final long posMs, final long durMs, final String state, final String error) {
        MainActivity inst = activeInstance;
        if (inst == null || inst.webView == null) return;
        inst.runOnUiThread(() -> {
            if (inst.webView == null) return;
            String safeState = (state == null ? "" : state).replace("'", "");
            String safeErr = (error == null ? "" : error).replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ");
            String js = "if (window.__sspotifyNativePlayerState) window.__sspotifyNativePlayerState("
                    + seq + "," + isPlaying + "," + posMs + "," + durMs + ",'" + safeState + "','" + safeErr + "');";
            inst.webView.evaluateJavascript(js, null);
        });
    }

    private SharedPreferences getDrivePrefs() {
        SharedPreferences drivePrefs = getSharedPreferences(DRIVE_PREFS_NAME, MODE_PRIVATE);
        if (!drivePrefs.contains(KEY_DRIVE_EMAIL)) {
            SharedPreferences legacy = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String legacyEmail = legacy.getString(KEY_DRIVE_EMAIL, "");
            String legacyToken = legacy.getString(KEY_DRIVE_TOKEN, "");
            if (!legacyEmail.isEmpty()) {
                drivePrefs.edit()
                        .putString(KEY_DRIVE_EMAIL, legacyEmail)
                        .putString(KEY_DRIVE_TOKEN, legacyToken)
                        .apply();
            }
        }
        return drivePrefs;
    }

    private synchronized String refreshGoogleAccessTokenNative() {
        SharedPreferences prefs = getDrivePrefs();
        String refreshToken = prefs.getString(KEY_DRIVE_REFRESH_TOKEN, "");
        if (refreshToken.isEmpty()) return "";

        try {
            URL tokenUrl = new URL("https://oauth2.googleapis.com/token");
            HttpURLConnection conn = (HttpURLConnection) tokenUrl.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");

            String body = "client_id=" + Uri.encode(GOOGLE_CLIENT_ID)
                    + "&client_secret=" + Uri.encode(GOOGLE_CLIENT_SECRET)
                    + "&refresh_token=" + Uri.encode(refreshToken)
                    + "&grant_type=refresh_token";

            OutputStream os = conn.getOutputStream();
            os.write(body.getBytes(StandardCharsets.UTF_8));
            os.flush();
            os.close();

            if (conn.getResponseCode() == 200) {
                BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                StringBuilder resp = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) resp.append(line);
                br.close();

                JSONObject json = new JSONObject(resp.toString());
                String newAccess = json.optString("access_token", "");
                if (!newAccess.isEmpty()) {
                    long expiresIn = json.optLong("expires_in", 3500L);
                    long expiryMs = System.currentTimeMillis() + Math.max(60L, expiresIn - 90L) * 1000L;
                    SharedPreferences.Editor ed = prefs.edit()
                            .putString(KEY_DRIVE_TOKEN, newAccess)
                            .putLong(KEY_DRIVE_TOKEN_EXPIRY, expiryMs);
                    String newRefresh = json.optString("refresh_token", "");
                    if (!newRefresh.isEmpty()) {
                        ed.putString(KEY_DRIVE_REFRESH_TOKEN, newRefresh);
                    }
                    ed.apply();
                    return newAccess;
                }
            }
        } catch (Exception ignored) {}
        return "";
    }

    public class SSpotifyNativeBridge {
        @JavascriptInterface
        public void checkForUpdates() {
            checkOtaUpdates(true);
        }

        @JavascriptInterface
        public void reloadApp() {
            runOnUiThread(() -> loadAppUrl());
        }

        @JavascriptInterface
        public String getAppVersion() {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            return prefs.getString(KEY_OTA_VERSION, DEFAULT_VERSION);
        }

        @JavascriptInterface
        public String getPendingApkVersion() {
            return (pendingApkFile != null && pendingApkFile.exists()) ? pendingApkVersion : "";
        }

        @JavascriptInterface
        public void installPendingApkUpdate() {
            runOnUiThread(() -> installDownloadedApk());
        }

        @JavascriptInterface
        public void loginGoogleDrive() {
            runOnUiThread(() -> startGoogleOAuth());
        }

        @JavascriptInterface
        public void disconnectGoogleDrive() {
            getDrivePrefs().edit()
                    .remove(KEY_DRIVE_EMAIL)
                    .remove(KEY_DRIVE_TOKEN)
                    .remove(KEY_DRIVE_REFRESH_TOKEN)
                    .remove(KEY_DRIVE_TOKEN_EXPIRY)
                    .remove(KEY_DRIVE_FOLDER_ID)
                    .putString(KEY_STORAGE_MODE, "local")
                    .apply();
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
                    .remove(KEY_DRIVE_EMAIL)
                    .remove(KEY_DRIVE_TOKEN)
                    .apply();
        }

        @JavascriptInterface
        public String getGoogleDriveAccount() {
            return getDrivePrefs().getString(KEY_DRIVE_EMAIL, "");
        }

        @JavascriptInterface
        public String getGoogleDriveToken() {
            SharedPreferences prefs = getDrivePrefs();
            String token = prefs.getString(KEY_DRIVE_TOKEN, "");
            long expiry = prefs.getLong(KEY_DRIVE_TOKEN_EXPIRY, 0L);
            String refresh = prefs.getString(KEY_DRIVE_REFRESH_TOKEN, "");
            if (!refresh.isEmpty() && (token.isEmpty() || System.currentTimeMillis() >= expiry)) {
                String refreshed = refreshGoogleAccessTokenNative();
                if (!refreshed.isEmpty()) return refreshed;
            }
            return token;
        }

        @JavascriptInterface
        public String refreshGoogleDriveToken() {
            String refreshed = refreshGoogleAccessTokenNative();
            return refreshed.isEmpty() ? getDrivePrefs().getString(KEY_DRIVE_TOKEN, "") : refreshed;
        }

        @JavascriptInterface
        public String getStorageMode() {
            return getDrivePrefs().getString(KEY_STORAGE_MODE, "");
        }

        @JavascriptInterface
        public void setStorageMode(String mode) {
            if (mode == null || mode.isEmpty()) return;
            getDrivePrefs().edit().putString(KEY_STORAGE_MODE, mode).apply();
        }

        @JavascriptInterface
        public String getDriveFolderId() {
            return getDrivePrefs().getString(KEY_DRIVE_FOLDER_ID, "");
        }

        @JavascriptInterface
        public void setDriveFolderId(String folderId) {
            if (folderId == null) return;
            getDrivePrefs().edit().putString(KEY_DRIVE_FOLDER_ID, folderId).apply();
        }

        @JavascriptInterface
        public boolean hasFullAudioProxy() {
            return true;
        }

        @JavascriptInterface
        public String getLastFullAudioError() {
            return lastFullAudioError;
        }

        @JavascriptInterface
        public void updateMediaNotification(String title, String artist, String artUrl, boolean isPlaying, long positionMs, long durationMs) {
            Intent intent = new Intent(MainActivity.this, MediaPlaybackService.class);
            intent.setAction(MediaPlaybackService.ACTION_UPDATE);
            intent.putExtra(MediaPlaybackService.EXTRA_TITLE, title != null ? title : "SSpotify");
            intent.putExtra(MediaPlaybackService.EXTRA_ARTIST, artist != null ? artist : "");
            intent.putExtra(MediaPlaybackService.EXTRA_ART_URL, artUrl != null ? artUrl : "");
            intent.putExtra(MediaPlaybackService.EXTRA_IS_PLAYING, isPlaying);
            intent.putExtra(MediaPlaybackService.EXTRA_POSITION_MS, positionMs);
            intent.putExtra(MediaPlaybackService.EXTRA_DURATION_MS, durationMs);
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && isPlaying) {
                    startForegroundService(intent);
                } else {
                    startService(intent);
                }
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void stopMediaNotification() {
            try {
                stopService(new Intent(MainActivity.this, MediaPlaybackService.class));
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public boolean nativeHasCachedOfflineFile(String trackKey) {
            try {
                File f = getOfflineFileForKey(trackKey);
                return f != null && f.exists() && f.length() > 8192L;
            } catch (Exception ignored) {
                return false;
            }
        }

        @JavascriptInterface
        public boolean nativeWriteOfflineChunk(String trackKey, String base64Chunk, boolean reset) {
            try {
                File dir = new File(getCacheDir(), "offline_cache");
                if (!dir.exists()) dir.mkdirs();
                String safeName = Integer.toHexString((trackKey == null ? "" : trackKey).hashCode()) + ".m4a";
                File outFile = new File(dir, safeName);
                if (reset && outFile.exists()) outFile.delete();
                byte[] bytes = Base64.decode(base64Chunk, Base64.DEFAULT);
                FileOutputStream fos = new FileOutputStream(outFile, !reset);
                fos.write(bytes);
                fos.close();
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }

        @JavascriptInterface
        public void nativePlayOfflineTrack(final long seq, final String trackKey, final String title, final String artist, final String artUrl, final boolean normEnabled) {
            activeNativePlaySeq = seq;
            new Thread(() -> {
                File offlineFile = getOfflineFileForKey(trackKey);
                if (offlineFile == null || !offlineFile.exists() || offlineFile.length() <= 8192L) {
                    dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", "Archivo offline no encontrado");
                    return;
                }
                remuxDashToStandardM4a(offlineFile);
                float[] norm = measureFileLoudnessParams(offlineFile, "off:" + trackKey);
                if (seq != activeNativePlaySeq) return;
                sendPlayFileIntentToService(seq, offlineFile.getAbsolutePath(), "", title, artist, artUrl, norm[0], (int) norm[1], normEnabled);
            }).start();
        }

        @JavascriptInterface
        public void nativePlayTrack(final long seq, final String videoId, final String query, final String fallbackUrl, final String driveFileId, final String title, final String artist, final String artUrl, final boolean normEnabled) {
            activeNativePlaySeq = seq;
            new Thread(() -> {
                try {
                    String cacheKey = (videoId != null && !videoId.isEmpty())
                            ? ("v:" + videoId)
                            : ((driveFileId != null && !driveFileId.isEmpty())
                                    ? ("d:" + driveFileId)
                                    : ("q:" + (query == null ? "" : query.trim().toLowerCase())));

                    File localFile = getExistingLocalCacheFile(cacheKey);

                    if (localFile == null && driveFileId != null && !driveFileId.isEmpty()) {
                        String bearer = getGoogleDriveToken();
                        if (!bearer.isEmpty()) {
                            String driveUrl = "https://www.googleapis.com/drive/v3/files/" + Uri.encode(driveFileId) + "?alt=media";
                            localFile = downloadDirectUrlToCacheFile(driveUrl, cacheKey, bearer, true);
                        }
                    }

                    if (localFile == null) {
                        ResolvedAudio resolved = resolveOrGetCachedAudio(videoId, query);
                        if (seq != activeNativePlaySeq) return;
                        if (resolved != null) {
                            localFile = downloadFullAudioToCacheFile(resolved, cacheKey);
                        }
                    }

                    if (seq != activeNativePlaySeq) return;

                    if (localFile != null && localFile.exists() && localFile.length() > 8192L) {
                        remuxDashToStandardM4a(localFile);
                        float[] norm = measureFileLoudnessParams(localFile, cacheKey);
                        if (seq != activeNativePlaySeq) return;
                        sendPlayFileIntentToService(seq, localFile.getAbsolutePath(), "", title, artist, artUrl, norm[0], (int) norm[1], normEnabled);
                        return;
                    }

                    if (fallbackUrl != null && !fallbackUrl.isEmpty()) {
                        sendPlayFileIntentToService(seq, "", fallbackUrl, title, artist, artUrl, 0.78f, 0, normEnabled);
                        return;
                    }

                    String err = lastFullAudioError.isEmpty() ? "No se pudo obtener el audio completo" : lastFullAudioError;
                    dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", err);
                } catch (Exception e) {
                    if (seq == activeNativePlaySeq) {
                        dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", "Error de audio: " + e.getMessage());
                    }
                }
            }).start();
        }

        @JavascriptInterface
        public void nativePause() {
            Intent intent = new Intent(MainActivity.this, MediaPlaybackService.class);
            intent.setAction(MediaPlaybackService.ACTION_NATIVE_PAUSE);
            try { startService(intent); } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void nativeResume() {
            Intent intent = new Intent(MainActivity.this, MediaPlaybackService.class);
            intent.setAction(MediaPlaybackService.ACTION_NATIVE_RESUME);
            try { startService(intent); } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void nativeSeekTo(long posMs) {
            Intent intent = new Intent(MainActivity.this, MediaPlaybackService.class);
            intent.setAction(MediaPlaybackService.ACTION_NATIVE_SEEK);
            intent.putExtra(MediaPlaybackService.EXTRA_POSITION_MS, Math.max(0L, posMs));
            try { startService(intent); } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void nativeSetLoudnessNorm(boolean enabled) {
            Intent intent = new Intent(MainActivity.this, MediaPlaybackService.class);
            intent.setAction(MediaPlaybackService.ACTION_SET_NORM);
            intent.putExtra(MediaPlaybackService.EXTRA_NORM_ENABLED, enabled);
            try { startService(intent); } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String resolveRedirectUrl(String urlString) {
            String current = urlString;
            for (int i = 0; i < 6; i++) {
                try {
                    URL url = new URL(current);
                    HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36");
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(8000);
                    int code = conn.getResponseCode();
                    if (code >= 300 && code < 400) {
                        String loc = conn.getHeaderField("Location");
                        if (loc != null && !loc.isEmpty()) {
                            current = new URL(url, loc).toString();
                            continue;
                        }
                    }
                    return current;
                } catch (Exception e) {
                    return current;
                }
            }
            return current;
        }

        private String performHttpGet(String urlString, String bearerToken) {
            try {
                String resolved = resolveRedirectUrl(urlString);
                URL url = new URL(resolved);
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36");
                conn.setRequestProperty("Accept-Language", "es-ES,es;q=0.9,en;q=0.8");
                if (bearerToken != null && !bearerToken.isEmpty()) {
                    conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
                    conn.setRequestProperty("Origin", "https://open.spotify.com");
                    conn.setRequestProperty("Referer", "https://open.spotify.com/");
                    conn.setRequestProperty("Accept", "application/json");
                }
                conn.setConnectTimeout(12000);
                conn.setReadTimeout(12000);
                BufferedReader in = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                StringBuilder response = new StringBuilder();
                String line;
                while ((line = in.readLine()) != null) {
                    response.append(line).append("\n");
                }
                in.close();
                return response.toString();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public String fetchUrl(String urlString) {
            return performHttpGet(urlString, "");
        }

        @JavascriptInterface
        public String fetchUrlWithBearer(String urlString, String bearerToken) {
            return performHttpGet(urlString, bearerToken);
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        activeInstance = this;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, 901);
            }
        }

        // Spotify Dark Theme Status Bar & Navigation Bar
        Window window = getWindow();
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(Color.parseColor("#121212"));
        window.setNavigationBarColor(Color.parseColor("#121212"));

        webView = new WebView(this);
        setContentView(webView);

        // Directorio interno privado para actualizaciones Over-The-Air (OTA)
        File liveDir = new File(getFilesDir(), "www");
        if (!liveDir.exists()) {
            liveDir.mkdirs();
        }

        // Si se instaló un APK nuevo encima de uno anterior, limpiar solo el OTA viejo (sin tocar sesión de Drive)
        SharedPreferences otaPrefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String lastApkVersion = otaPrefs.getString("bundled_apk_version", "");
        if (!DEFAULT_VERSION.equals(lastApkVersion)) {
            File staleLiveIndex = new File(liveDir, "index.html");
            if (staleLiveIndex.exists()) staleLiveIndex.delete();
            otaPrefs.edit()
                    .putString("bundled_apk_version", DEFAULT_VERSION)
                    .putString(KEY_OTA_VERSION, DEFAULT_VERSION)
                    .apply();
        }
        getDrivePrefs();

        try {
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setAcceptThirdPartyCookies(webView, true);
        } catch (Exception ignored) {}

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/live/", new WebViewAssetLoader.InternalStoragePathHandler(this, liveDir))
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        // User agent tipo Chrome Mobile para permitir autenticación OAuth oficial de Google
        settings.setUserAgentString("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");

        webView.setBackgroundColor(Color.parseColor("#121212"));
        webView.setWebChromeClient(new WebChromeClient());

        webView.setWebViewClient(new WebViewClientCompat() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri != null && uri.toString().startsWith("http://127.0.0.1:53218/")) {
                    String code = uri.getQueryParameter("code");
                    if (code != null && !code.isEmpty()) {
                        processGoogleAuthCode(code);
                    } else {
                        loadAppUrl();
                    }
                    return true;
                }
                return false;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri != null && uri.toString().startsWith("http://127.0.0.1:53218/")) {
                    String code = uri.getQueryParameter("code");
                    if (code != null && !code.isEmpty()) {
                        processGoogleAuthCode(code);
                    }
                    return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream("Autenticando con Google...".getBytes(StandardCharsets.UTF_8)));
                }
                if (uri != null && "appassets.androidplatform.net".equalsIgnoreCase(uri.getHost()) && "/full-audio".equals(uri.getPath())) {
                    return handleFullAudioRequest(uri, request.getRequestHeaders());
                }
                if (uri != null && "appassets.androidplatform.net".equalsIgnoreCase(uri.getHost()) && "/proxy-audio".equals(uri.getPath())) {
                    return handleProxyAudioRequest(uri, request.getRequestHeaders());
                }
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }
        });

        // Conectar puente de JavaScript con Android
        webView.addJavascriptInterface(new SSpotifyNativeBridge(), "SSpotifyNative");

        // Cargar versión en vivo si ya se actualizó OTA, o la empaquetada inicial
        loadAppUrl();

        // Control de botón ATRÁS de Android (si está en Google Login, vuelve a la app)
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.getUrl() != null && webView.getUrl().contains("accounts.google.com")) {
                    loadAppUrl();
                    return;
                }
                if (webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });

        // Iniciar comprobador de actualizaciones automáticas en segundo plano (cada 4 minutos)
        startOtaScheduler();
    }

    private void startGoogleOAuth() {
        String url = "https://accounts.google.com/o/oauth2/v2/auth"
                + "?client_id=" + Uri.encode(GOOGLE_CLIENT_ID)
                + "&redirect_uri=" + Uri.encode(GOOGLE_REDIRECT_URI)
                + "&response_type=code"
                + "&scope=" + Uri.encode("openid email profile https://www.googleapis.com/auth/drive.file")
                + "&access_type=offline"
                + "&prompt=" + Uri.encode("consent select_account");
        webView.loadUrl(url);
    }

    private void processGoogleAuthCode(String code) {
        new Thread(() -> {
            try {
                // 1. Intercambiar authorization_code por tokens en https://oauth2.googleapis.com/token
                URL tokenUrl = new URL("https://oauth2.googleapis.com/token");
                HttpURLConnection conn = (HttpURLConnection) tokenUrl.openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");

                String body = "client_id=" + Uri.encode(GOOGLE_CLIENT_ID)
                        + "&client_secret=" + Uri.encode(GOOGLE_CLIENT_SECRET)
                        + "&code=" + Uri.encode(code)
                        + "&grant_type=authorization_code"
                        + "&redirect_uri=" + Uri.encode(GOOGLE_REDIRECT_URI);

                OutputStream os = conn.getOutputStream();
                os.write(body.getBytes(StandardCharsets.UTF_8));
                os.flush();
                os.close();

                if (conn.getResponseCode() == 200) {
                    BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                    StringBuilder resp = new StringBuilder();
                    String line;
                    while ((line = br.readLine()) != null) resp.append(line);
                    br.close();

                    JSONObject json = new JSONObject(resp.toString());
                    String accessToken = json.optString("access_token", "");
                    String refreshToken = json.optString("refresh_token", "");
                    long expiresIn = json.optLong("expires_in", 3500L);

                    // 2. Obtener el correo verificado de Google desde el endpoint UserInfo
                    URL uInfoUrl = new URL("https://www.googleapis.com/oauth2/v2/userinfo");
                    HttpURLConnection uConn = (HttpURLConnection) uInfoUrl.openConnection();
                    uConn.setRequestProperty("Authorization", "Bearer " + accessToken);

                    if (uConn.getResponseCode() == 200) {
                        BufferedReader uBr = new BufferedReader(new InputStreamReader(uConn.getInputStream(), StandardCharsets.UTF_8));
                        StringBuilder uResp = new StringBuilder();
                        while ((line = uBr.readLine()) != null) uResp.append(line);
                        uBr.close();

                        JSONObject uJson = new JSONObject(uResp.toString());
                        String verifiedEmail = uJson.optString("email", "");

                        if (!verifiedEmail.isEmpty()) {
                            long expiryMs = System.currentTimeMillis() + Math.max(60L, expiresIn - 90L) * 1000L;
                            SharedPreferences prefs = getDrivePrefs();
                            String currentMode = prefs.getString(KEY_STORAGE_MODE, "drive");
                            if (!"both".equals(currentMode)) currentMode = "drive";

                            SharedPreferences.Editor ed = prefs.edit()
                                    .putString(KEY_DRIVE_EMAIL, verifiedEmail)
                                    .putString(KEY_DRIVE_TOKEN, accessToken)
                                    .putLong(KEY_DRIVE_TOKEN_EXPIRY, expiryMs)
                                    .putString(KEY_STORAGE_MODE, currentMode);
                            if (!refreshToken.isEmpty()) {
                                ed.putString(KEY_DRIVE_REFRESH_TOKEN, refreshToken);
                            }
                            ed.apply();

                            try { CookieManager.getInstance().flush(); } catch (Exception ignored) {}

                            runOnUiThread(() -> {
                                loadAppUrl();
                                webView.postDelayed(() -> {
                                    webView.evaluateJavascript(
                                            "if (window.onGoogleDriveAuthSuccess) { window.onGoogleDriveAuthSuccess('" + verifiedEmail + "'); }",
                                            null
                                    );
                                }, 700);
                            });
                            return;
                        }
                    }
                }
            } catch (Exception ignored) {}

            runOnUiThread(() -> {
                loadAppUrl();
                webView.postDelayed(() -> {
                    webView.evaluateJavascript(
                            "if (window.showToast) { window.showToast('No se pudo verificar la cuenta de Google'); }",
                            null
                    );
                }, 700);
            });
        }).start();
    }

    private void loadAppUrl() {
        File liveIndex = new File(new File(getFilesDir(), "www"), "index.html");
        if (liveIndex.exists() && liveIndex.length() > 500) {
            webView.loadUrl("https://appassets.androidplatform.net/live/index.html");
        } else {
            webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html");
        }
    }

    private void startOtaScheduler() {
        stopOtaScheduler();
        otaScheduler = Executors.newSingleThreadScheduledExecutor();
        // Comprobar 4 segundos después de arrancar, y luego periódicamente cada 4 minutos
        otaScheduler.scheduleWithFixedDelay(() -> checkOtaUpdates(false), 4, 240, TimeUnit.SECONDS);
    }

    private void stopOtaScheduler() {
        if (otaScheduler != null && !otaScheduler.isShutdown()) {
            otaScheduler.shutdownNow();
            otaScheduler = null;
        }
    }

    private long getInstalledVersionCode() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return pi.getLongVersionCode();
            }
            return pi.versionCode;
        } catch (Exception e) {
            return 1L;
        }
    }

    private void installDownloadedApk() {
        File apk = pendingApkFile;
        if (apk == null || !apk.exists()) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
                webView.evaluateJavascript("if (window.showToast) window.showToast('Activa \"Instalar apps desconocidas\" para actualizar SSpotify');", null);
                Intent permIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName()));
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(permIntent);
                return;
            }
            Uri apkUri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(intent);
        } catch (Exception e) {
            webView.evaluateJavascript("if (window.showToast) window.showToast('No se pudo abrir el instalador de actualización');", null);
        }
    }

    private void downloadApkUpdateInBackground(final String apkUrl, final String apkVersion, final boolean openWhenReady) {
        if (apkUrl == null || apkUrl.isEmpty() || apkDownloadInProgress) return;
        File updateDir = new File(getCacheDir(), "apk_updates");
        if (!updateDir.exists()) updateDir.mkdirs();
        File targetApk = new File(updateDir, "SSpotify-" + apkVersion + ".apk");
        if (targetApk.exists() && targetApk.length() > 1000000L) {
            pendingApkFile = targetApk;
            pendingApkVersion = apkVersion;
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript("if (window.onApkUpdateReady) window.onApkUpdateReady('" + apkVersion + "');", null);
                }
                if (openWhenReady) installDownloadedApk();
            });
            return;
        }

        apkDownloadInProgress = true;
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                File tmpApk = new File(updateDir, "SSpotify-" + apkVersion + ".apk.tmp");
                if (tmpApk.exists()) tmpApk.delete();

                conn = (HttpURLConnection) new URL(apkUrl).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                if (conn.getResponseCode() >= 400) return;

                InputStream in = conn.getInputStream();
                FileOutputStream out = new FileOutputStream(tmpApk);
                byte[] buf = new byte[32768];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                out.flush();
                out.close();
                in.close();

                if (tmpApk.length() > 1000000L) {
                    File[] oldFiles = updateDir.listFiles();
                    if (oldFiles != null) {
                        for (File f : oldFiles) {
                            if (!f.equals(tmpApk) && !f.equals(targetApk)) f.delete();
                        }
                    }
                    if (targetApk.exists()) targetApk.delete();
                    if (tmpApk.renameTo(targetApk)) {
                        pendingApkFile = targetApk;
                        pendingApkVersion = apkVersion;
                        runOnUiThread(() -> {
                            if (webView != null) {
                                webView.evaluateJavascript("if (window.onApkUpdateReady) window.onApkUpdateReady('" + apkVersion + "');", null);
                            }
                            if (openWhenReady) installDownloadedApk();
                        });
                    }
                } else {
                    tmpApk.delete();
                }
            } catch (Exception ignored) {
            } finally {
                apkDownloadInProgress = false;
                if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }).start();
    }

    /**
     * Comprueba y descarga actualizaciones Over-The-Air y APK completas de SSpotify directamente
     * sin depender de enlaces privados.
     */
    private void checkOtaUpdates(boolean manualTrigger) {
        new Thread(() -> {
            try {
                URL url = new URL(GITHUB_PKG_URL + "?t=" + System.currentTimeMillis());
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                conn.setRequestProperty("Cache-Control", "no-cache");
                conn.connect();

                if (conn.getResponseCode() == 200) {
                    BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = reader.readLine()) != null) sb.append(line);
                    reader.close();

                    JSONObject json = new JSONObject(sb.toString());
                    String remoteVersion = json.optString("version", DEFAULT_VERSION);
                    String remoteApkVersion = json.optString("apkVersion", remoteVersion);
                    long remoteApkCode = json.optLong("apkVersionCode", 0L);
                    String remoteApkUrl = json.optString("apkUrl", "https://github.com/iansitooas/SSpotify-App/releases/latest/download/SSpotify.apk");

                    boolean needsApkUpdate = remoteApkCode > getInstalledVersionCode();
                    if (needsApkUpdate) {
                        downloadApkUpdateInBackground(remoteApkUrl, remoteApkVersion, manualTrigger);
                    }

                    SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
                    String currentVersion = prefs.getString(KEY_OTA_VERSION, DEFAULT_VERSION);

                    if (!remoteVersion.equals(currentVersion)) {
                        // Descargar el nuevo index.html actualizado
                        URL fileUrl = new URL(GITHUB_INDEX_URL + "?t=" + System.currentTimeMillis());
                        HttpURLConnection fileConn = (HttpURLConnection) fileUrl.openConnection();
                        fileConn.setConnectTimeout(8000);
                        fileConn.setReadTimeout(8000);
                        fileConn.setRequestProperty("Cache-Control", "no-cache");
                        fileConn.connect();

                        if (fileConn.getResponseCode() == 200) {
                            File liveDir = new File(getFilesDir(), "www");
                            if (!liveDir.exists()) liveDir.mkdirs();
                            File tempFile = new File(liveDir, "index.html.tmp");
                            File targetFile = new File(liveDir, "index.html");

                            InputStream in = fileConn.getInputStream();
                            FileOutputStream out = new FileOutputStream(tempFile);
                            byte[] buffer = new byte[8192];
                            int read;
                            while ((read = in.read(buffer)) != -1) {
                                out.write(buffer, 0, read);
                            }
                            out.flush();
                            out.close();
                            in.close();

                            if (tempFile.length() > 1000) {
                                if (targetFile.exists()) targetFile.delete();
                                if (tempFile.renameTo(targetFile)) {
                                    prefs.edit().putString(KEY_OTA_VERSION, remoteVersion).apply();
                                    runOnUiThread(() -> {
                                        if (!needsApkUpdate && webView != null) {
                                            webView.evaluateJavascript(
                                                    "if (window.onOtaUpdateReady) { window.onOtaUpdateReady('" + remoteVersion + "'); }",
                                                    null
                                            );
                                        }
                                    });
                                }
                            }
                        }
                    } else if (manualTrigger && !needsApkUpdate) {
                        runOnUiThread(() -> {
                            webView.evaluateJavascript(
                                    "if (window.showToast) { window.showToast('✓ SSpotify ya está actualizado (v" + currentVersion + ")'); }",
                                    null
                            );
                        });
                    }
                }
            } catch (Exception e) {
                if (manualTrigger) {
                    runOnUiThread(() -> {
                        webView.evaluateJavascript(
                                "if (window.showToast) { window.showToast('No se pudo comprobar actualizaciones'); }",
                                null
                        );
                    });
                }
            }
        }).start();
    }

    private static final String VISIONOS_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
    private static final String IOS_UA = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
    private static final String CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

    private static class ResolvedAudio {
        final String url;
        final String mimeType;
        final long contentLength;
        final String userAgent;
        final String referer;
        final long expiresAt;

        ResolvedAudio(String url, String mimeType, long contentLength, String userAgent, String referer) {
            this.url = url;
            this.mimeType = mimeType;
            this.contentLength = contentLength;
            this.userAgent = userAgent;
            this.referer = referer;
            this.expiresAt = System.currentTimeMillis() + 20 * 60 * 1000L;
        }
    }

    private final ConcurrentHashMap<String, ResolvedAudio> fullAudioCache = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Object> cacheKeyLocks = new ConcurrentHashMap<>();
    private final java.util.Set<String> activeBackgroundDownloads = java.util.Collections.newSetFromMap(new ConcurrentHashMap<>());
    private volatile String lastFullAudioError = "";
    private volatile String cachedVisitorData = "";

    private String httpGetRaw(String urlStr, String ua) {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", ua);
            conn.setRequestProperty("Accept-Language", "es-ES,es;q=0.9,en;q=0.8");
            if (urlStr.contains("youtube.com")) {
                conn.setRequestProperty("Cookie", "PREF=hl=en&tz=UTC; SOCS=CAI");
            }
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            if (conn.getResponseCode() >= 400) return "";
            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append("\n");
            br.close();
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private List<String> searchYoutubeVideoIdsNative(String query) {
        List<String> ids = new ArrayList<>();
        if (query == null || query.trim().isEmpty()) return ids;

        // 1. Vía rápida y sin consent wall: YouTube InnerTube /youtubei/v1/search JSON
        try {
            JSONObject client = new JSONObject();
            client.put("clientName", "WEB");
            client.put("clientVersion", "2.20241111.01.00");
            client.put("hl", "es");
            client.put("gl", "AR");
            JSONObject ctx = new JSONObject();
            ctx.put("client", client);
            JSONObject body = new JSONObject();
            body.put("context", ctx);
            body.put("query", query.trim() + " audio");

            HttpURLConnection conn = (HttpURLConnection) new URL("https://www.youtube.com/youtubei/v1/search?prettyPrint=false").openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("User-Agent", CHROME_UA);
            conn.setRequestProperty("Cookie", "PREF=hl=en&tz=UTC; SOCS=CAI");

            OutputStream os = conn.getOutputStream();
            os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            os.flush();
            os.close();

            if (conn.getResponseCode() == 200) {
                BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
                br.close();
                String jsonStr = sb.toString();

                Matcher vm = Pattern.compile("\"visitorData\":\"([^\"]+)\"").matcher(jsonStr);
                if (vm.find()) cachedVisitorData = vm.group(1);

                Matcher m = Pattern.compile("\"videoRenderer\":\\{\"videoId\":\"([A-Za-z0-9_-]{11})\"").matcher(jsonStr);
                while (m.find() && ids.size() < 3) {
                    String vid = m.group(1);
                    if (!ids.contains(vid)) ids.add(vid);
                }
            }
        } catch (Exception ignored) {}

        // 2. Respaldo HTML si InnerTube search no devolvió IDs
        if (ids.isEmpty()) {
            String searchUrl = "https://www.youtube.com/results?search_query=" + Uri.encode(query.trim() + " audio");
            String html = httpGetRaw(searchUrl, CHROME_UA);
            Matcher m = Pattern.compile("\"videoRenderer\":\\{\"videoId\":\"([A-Za-z0-9_-]{11})\"").matcher(html);
            while (m.find() && ids.size() < 3) {
                String vid = m.group(1);
                if (!ids.contains(vid)) ids.add(vid);
            }
            if (ids.isEmpty()) {
                Matcher fallback = Pattern.compile("\"videoId\":\"([A-Za-z0-9_-]{11})\"").matcher(html);
                while (fallback.find() && ids.size() < 3) {
                    String vid = fallback.group(1);
                    if (!ids.contains(vid)) ids.add(vid);
                }
            }
        }
        return ids;
    }

    private ResolvedAudio resolveYoutubePlayerAudio(String videoId, boolean useIos) {
        if (videoId == null || videoId.length() != 11) return null;
        try {
            String visitorData = "";
            String embedHtml = httpGetRaw("https://www.youtube.com/embed/" + videoId, CHROME_UA);
            Matcher vm = Pattern.compile("\"visitorData\":\"([^\"]+)\"").matcher(embedHtml);
            if (vm.find()) visitorData = vm.group(1);
            if (visitorData.isEmpty()) visitorData = cachedVisitorData;
            if (visitorData.isEmpty()) {
                String homeHtml = httpGetRaw("https://www.youtube.com/", CHROME_UA);
                Matcher hm = Pattern.compile("\"visitorData\":\"([^\"]+)\"").matcher(homeHtml);
                if (hm.find()) visitorData = hm.group(1);
            }
            if (!visitorData.isEmpty()) cachedVisitorData = visitorData;

            String ua = useIos ? IOS_UA : VISIONOS_UA;
            JSONObject client = new JSONObject();
            if (useIos) {
                client.put("clientName", "IOS");
                client.put("clientVersion", "20.10.4");
                client.put("deviceMake", "Apple");
                client.put("deviceModel", "iPhone16,2");
                client.put("userAgent", IOS_UA);
                client.put("osName", "iPhone");
                client.put("osVersion", "18.3.2.22D82");
                client.put("hl", "en");
                client.put("gl", "US");
            } else {
                client.put("clientName", "VISIONOS");
                client.put("clientVersion", "1.02");
                client.put("deviceMake", "Apple");
                client.put("deviceModel", "RealityDevice17,1");
                client.put("userAgent", VISIONOS_UA);
                client.put("osName", "visionOS");
                client.put("osVersion", "26.5.23O471");
                client.put("hl", "en");
                client.put("timeZone", "UTC");
                client.put("utcOffsetMinutes", 0);
            }

            JSONObject context = new JSONObject();
            context.put("client", client);

            JSONObject payload = new JSONObject();
            payload.put("context", context);
            payload.put("videoId", videoId);
            if (!useIos) {
                JSONObject html5 = new JSONObject();
                html5.put("html5Preference", "HTML5_PREF_WANTS");
                JSONObject playback = new JSONObject();
                playback.put("contentPlaybackContext", html5);
                payload.put("playbackContext", playback);
            }
            payload.put("contentCheckOk", true);
            payload.put("racyCheckOk", true);

            HttpURLConnection conn = (HttpURLConnection) new URL("https://www.youtube.com/youtubei/v1/player?prettyPrint=false").openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("User-Agent", ua);
            conn.setRequestProperty("X-Youtube-Client-Name", useIos ? "5" : "101");
            conn.setRequestProperty("X-Youtube-Client-Version", useIos ? "20.10.4" : "1.02");
            conn.setRequestProperty("Origin", "https://www.youtube.com");
            conn.setRequestProperty("Cookie", "PREF=hl=en&tz=UTC; SOCS=CAI");
            if (!visitorData.isEmpty()) conn.setRequestProperty("X-Goog-Visitor-Id", visitorData);

            OutputStream os = conn.getOutputStream();
            os.write(payload.toString().getBytes(StandardCharsets.UTF_8));
            os.flush();
            os.close();

            int status = conn.getResponseCode();
            if (status != 200) {
                lastFullAudioError = "YT player HTTP " + status;
                return null;
            }
            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            br.close();

            JSONObject root = new JSONObject(sb.toString());
            JSONObject playability = root.optJSONObject("playabilityStatus");
            String playStatus = playability != null ? playability.optString("status", "") : "";
            JSONObject streaming = root.optJSONObject("streamingData");
            if (streaming == null) {
                lastFullAudioError = "YT playability=" + playStatus;
                return null;
            }
            JSONArray formats = streaming.optJSONArray("adaptiveFormats");
            if (formats == null) {
                lastFullAudioError = "YT sin adaptiveFormats";
                return null;
            }

            JSONObject chosen = null;
            for (int i = 0; i < formats.length(); i++) {
                JSONObject f = formats.getJSONObject(i);
                String mime = f.optString("mimeType", "");
                if (!mime.startsWith("audio/") || !f.has("url")) continue;
                int itag = f.optInt("itag", 0);
                if (itag == 140) {
                    chosen = f;
                    break;
                }
                if (chosen == null || (mime.contains("audio/mp4") && !chosen.optString("mimeType", "").contains("audio/mp4"))) {
                    chosen = f;
                }
            }
            if (chosen == null) {
                lastFullAudioError = "YT sin formato de audio directo";
                return null;
            }

            String streamUrl = chosen.optString("url", "");
            if (streamUrl.isEmpty()) return null;
            String mimeType = chosen.optString("mimeType", "audio/mp4").split(";")[0].trim();
            long contentLen = chosen.optLong("contentLength", 0L);
            return new ResolvedAudio(streamUrl, mimeType, contentLen, ua, "");
        } catch (Exception e) {
            lastFullAudioError = "YT err: " + e.getMessage();
            return null;
        }
    }

    private ResolvedAudio resolveYoutubeWithFallback(String videoId) {
        // VISIONOS soporta descarga completa y rangos vía ?range= sin HTTP 403 en el 2do chunk (a diferencia de IOS).
        return resolveYoutubePlayerAudio(videoId, false);
    }

    private ResolvedAudio resolveJioSaavnAudio(String query) {
        if (query == null || query.trim().isEmpty()) return null;
        try {
            String searchJson = httpGetRaw(
                    "https://www.jiosaavn.com/api.php?__call=search.getResults&p=1&q=" + Uri.encode(query.trim()) + "&_format=json&_marker=0&api_version=4&ctx=web6dot0",
                    CHROME_UA
            );
            if (searchJson.isEmpty()) return null;
            JSONObject root = new JSONObject(searchJson);
            JSONArray results = root.optJSONArray("results");
            if (results == null || results.length() == 0) return null;
            JSONObject first = results.getJSONObject(0);
            JSONObject more = first.optJSONObject("more_info");
            String enc = more != null ? more.optString("encrypted_media_url", "") : "";
            if (enc.isEmpty()) return null;

            String authJson = httpGetRaw(
                    "https://www.jiosaavn.com/api.php?__call=song.generateAuthToken&url=" + Uri.encode(enc) + "&bitrate=128&api_version=4&_format=json&ctx=web6dot0&_marker=0",
                    CHROME_UA
            );
            if (authJson.isEmpty()) return null;
            JSONObject authObj = new JSONObject(authJson);
            String authUrl = authObj.optString("auth_url", "");
            if (authUrl.isEmpty()) return null;
            return new ResolvedAudio(authUrl, "audio/mp4", 0L, CHROME_UA, "https://www.jiosaavn.com/");
        } catch (Exception e) {
            return null;
        }
    }

    private File getOfflineFileForKey(String trackKey) {
        if (trackKey == null || trackKey.isEmpty()) return null;
        File dir = new File(getCacheDir(), "offline_cache");
        return new File(dir, Integer.toHexString(trackKey.hashCode()) + ".m4a");
    }

    private File getExistingLocalCacheFile(String cacheKey) {
        try {
            File dir = new File(getCacheDir(), "fullaudio_cache");
            File f = new File(dir, Integer.toHexString(cacheKey.hashCode()) + ".m4a");
            if (f.exists() && f.length() > 50000L) return f;
        } catch (Exception ignored) {}
        return null;
    }

    private File downloadDirectUrlToCacheFile(String urlStr, String cacheKey, String bearerToken, boolean allowBearerRefresh) {
        Object lock = cacheKeyLocks.computeIfAbsent(cacheKey, k -> new Object());
        synchronized (lock) {
            try {
                File dir = new File(getCacheDir(), "fullaudio_cache");
                if (!dir.exists()) dir.mkdirs();
                File outFile = new File(dir, Integer.toHexString(cacheKey.hashCode()) + ".m4a");
                if (outFile.exists() && outFile.length() > 50000L) return outFile;

                File tmpFile = new File(dir, Integer.toHexString(cacheKey.hashCode()) + ".dl.tmp");
                String token = bearerToken == null ? "" : bearerToken;
                for (int attempt = 0; attempt < 2; attempt++) {
                    HttpURLConnection conn = null;
                    try {
                        conn = (HttpURLConnection) new URL(urlStr).openConnection();
                        conn.setInstanceFollowRedirects(true);
                        conn.setRequestProperty("User-Agent", CHROME_UA);
                        if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(20000);
                        int code = conn.getResponseCode();
                        if (code == 401 && allowBearerRefresh && attempt == 0) {
                            String refreshed = refreshGoogleAccessTokenNative();
                            if (!refreshed.isEmpty()) {
                                token = refreshed;
                                conn.disconnect();
                                continue;
                            }
                        }
                        if (code >= 400) {
                            lastFullAudioError = "Download HTTP " + code;
                            return null;
                        }
                        InputStream is = conn.getInputStream();
                        FileOutputStream fos = new FileOutputStream(tmpFile);
                        byte[] buf = new byte[32768];
                        int n;
                        long total = 0L;
                        while ((n = is.read(buf)) != -1) {
                            fos.write(buf, 0, n);
                            total += n;
                        }
                        fos.flush();
                        fos.close();
                        is.close();
                        if (total > 8192L) {
                            if (outFile.exists()) outFile.delete();
                            if (tmpFile.renameTo(outFile)) return outFile;
                            return tmpFile;
                        }
                        tmpFile.delete();
                        return null;
                    } finally {
                        if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
                    }
                }
            } catch (Exception e) {
                lastFullAudioError = "DL err: " + e.getMessage();
            }
            return null;
        }
    }

    // Remuxa MP4 fragmentado (ftypdash de YouTube) a .m4a estándar progresivo sin recodificar (~30-80ms)
    // para que MediaPlayer en cualquier Android reproduzca y salte de segundo sin detenerse.
    private void remuxDashToStandardM4a(File file) {
        if (file == null || !file.exists() || file.length() < 50000L) return;
        File tmpStd = new File(file.getParentFile(), file.getName() + ".std.tmp");
        MediaExtractor extractor = null;
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        try {
            byte[] head = new byte[12];
            try (FileInputStream fis = new FileInputStream(file)) {
                if (fis.read(head) < 12) return;
            }
            String brand = new String(head, 4, 8, StandardCharsets.US_ASCII);
            if (!"ftypdash".equals(brand)) return;

            extractor = new MediaExtractor();
            extractor.setDataSource(file.getAbsolutePath());
            int audioTrackIdx = -1;
            MediaFormat audioFormat = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat fmt = extractor.getTrackFormat(i);
                String mime = fmt.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    audioTrackIdx = i;
                    audioFormat = fmt;
                    break;
                }
            }
            if (audioTrackIdx < 0 || audioFormat == null) return;

            extractor.selectTrack(audioTrackIdx);
            if (tmpStd.exists()) tmpStd.delete();
            muxer = new MediaMuxer(tmpStd.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            int muxTrack = muxer.addTrack(audioFormat);
            muxer.start();
            muxerStarted = true;

            ByteBuffer buffer = ByteBuffer.allocate(512 * 1024);
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            long lastPts = -1L;
            while (true) {
                info.offset = 0;
                int sampleSize = extractor.readSampleData(buffer, 0);
                if (sampleSize < 0) break;
                long pts = extractor.getSampleTime();
                if (pts < 0L) pts = (lastPts < 0L) ? 0L : (lastPts + 21333L);
                if (lastPts >= 0L && pts <= lastPts) pts = lastPts + 1L;
                lastPts = pts;

                info.size = sampleSize;
                info.presentationTimeUs = pts;
                int exFlags = extractor.getSampleFlags();
                info.flags = ((exFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0) ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;
                muxer.writeSampleData(muxTrack, buffer, info);
                extractor.advance();
            }

            muxer.stop();
            muxer.release();
            muxer = null;
            muxerStarted = false;
            extractor.release();
            extractor = null;

            if (tmpStd.exists() && tmpStd.length() > 50000L) {
                file.delete();
                tmpStd.renameTo(file);
            } else if (tmpStd.exists()) {
                tmpStd.delete();
            }
        } catch (Throwable ignored) {
            try { if (tmpStd.exists()) tmpStd.delete(); } catch (Exception ignored2) {}
        } finally {
            if (muxer != null) {
                try { if (muxerStarted) muxer.stop(); } catch (Exception ignored) {}
                try { muxer.release(); } catch (Exception ignored) {}
            }
            if (extractor != null) {
                try { extractor.release(); } catch (Exception ignored) {}
            }
        }
    }

    private float[] measureFileLoudnessParams(File file, String cacheKey) {
        if (cacheKey != null) {
            float[] cached = loudnessParamCache.get(cacheKey);
            if (cached != null) return cached;
        }
        float[] fallback = new float[]{0.78f, 0f};
        MediaExtractor extractor = null;
        MediaCodec codec = null;
        try {
            extractor = new MediaExtractor();
            extractor.setDataSource(file.getAbsolutePath());
            int audioIdx = -1;
            MediaFormat fmt = null;
            for (int i = 0; i < extractor.getTrackCount(); i++) {
                MediaFormat f = extractor.getTrackFormat(i);
                String m = f.getString(MediaFormat.KEY_MIME);
                if (m != null && m.startsWith("audio/")) {
                    audioIdx = i;
                    fmt = f;
                    break;
                }
            }
            if (audioIdx < 0 || fmt == null) return fallback;
            extractor.selectTrack(audioIdx);
            long durUs = fmt.containsKey(MediaFormat.KEY_DURATION) ? fmt.getLong(MediaFormat.KEY_DURATION) : 0L;
            if (durUs > 8_000_000L) {
                extractor.seekTo(5_000_000L, MediaExtractor.SEEK_TO_CLOSEST_SYNC);
            }

            String mime = fmt.getString(MediaFormat.KEY_MIME);
            codec = MediaCodec.createDecoderByType(mime);
            codec.configure(fmt, null, null, 0);
            codec.start();

            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            double sumSq = 0.0;
            long activeSamples = 0L;
            boolean inputDone = false;
            int outFrames = 0;
            long deadlineMs = System.currentTimeMillis() + 900L;

            while (outFrames < 120 && System.currentTimeMillis() < deadlineMs) {
                if (!inputDone) {
                    int inIdx = codec.dequeueInputBuffer(8000L);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = codec.getInputBuffer(inIdx);
                        if (inBuf != null) {
                            int sz = extractor.readSampleData(inBuf, 0);
                            if (sz < 0) {
                                codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                inputDone = true;
                            } else {
                                codec.queueInputBuffer(inIdx, 0, sz, Math.max(0L, extractor.getSampleTime()), 0);
                                extractor.advance();
                            }
                        }
                    }
                }
                int outIdx = codec.dequeueOutputBuffer(info, 8000L);
                if (outIdx >= 0) {
                    ByteBuffer outBuf = codec.getOutputBuffer(outIdx);
                    if (outBuf != null && info.size > 0) {
                        outBuf.position(info.offset);
                        outBuf.limit(info.offset + info.size);
                        outBuf.order(java.nio.ByteOrder.LITTLE_ENDIAN);
                        while (outBuf.remaining() >= 2) {
                            short s = outBuf.getShort();
                            double norm = s / 32768.0;
                            if (Math.abs(norm) > 0.005) {
                                sumSq += norm * norm;
                                activeSamples++;
                            }
                        }
                        outFrames++;
                    }
                    codec.releaseOutputBuffer(outIdx, false);
                    if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) break;
                }
            }

            if (activeSamples > 200L) {
                double rms = Math.sqrt(sumSq / activeSamples);
                double rmsDb = 20.0 * Math.log10(Math.max(1e-5, rms));
                if (rmsDb > -45.0) {
                    double diffDb = -16.0 - rmsDb;
                    float vol;
                    float boostMb;
                    if (diffDb <= 0.0) {
                        vol = (float) Math.max(0.28, Math.min(1.0, Math.pow(10.0, diffDb / 20.0)));
                        boostMb = 0f;
                    } else {
                        vol = 1.0f;
                        boostMb = (float) Math.min(900.0, Math.round(diffDb * 100.0));
                    }
                    float[] res = new float[]{vol, boostMb};
                    if (cacheKey != null) loudnessParamCache.put(cacheKey, res);
                    return res;
                }
            }
        } catch (Throwable ignored) {
        } finally {
            if (codec != null) {
                try { codec.stop(); } catch (Exception ignored) {}
                try { codec.release(); } catch (Exception ignored) {}
            }
            if (extractor != null) {
                try { extractor.release(); } catch (Exception ignored) {}
            }
        }
        return fallback;
    }

    private void sendPlayFileIntentToService(long seq, String filePath, String url, String title, String artist, String artUrl, float vol, int boostMb, boolean normEnabled) {
        Intent intent = new Intent(MainActivity.this, MediaPlaybackService.class);
        intent.setAction(MediaPlaybackService.ACTION_PLAY_FILE);
        intent.putExtra(MediaPlaybackService.EXTRA_SEQ, seq);
        intent.putExtra(MediaPlaybackService.EXTRA_FILE_PATH, filePath != null ? filePath : "");
        intent.putExtra(MediaPlaybackService.EXTRA_URL, url != null ? url : "");
        intent.putExtra(MediaPlaybackService.EXTRA_TITLE, (title != null && !title.isEmpty()) ? title : "SSpotify");
        intent.putExtra(MediaPlaybackService.EXTRA_ARTIST, artist != null ? artist : "");
        intent.putExtra(MediaPlaybackService.EXTRA_ART_URL, artUrl != null ? artUrl : "");
        intent.putExtra(MediaPlaybackService.EXTRA_VOLUME, vol);
        intent.putExtra(MediaPlaybackService.EXTRA_BOOST_MB, boostMb);
        intent.putExtra(MediaPlaybackService.EXTRA_NORM_ENABLED, normEnabled);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent);
            } else {
                startService(intent);
            }
        } catch (Exception e) {
            dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", "Service err: " + e.getMessage());
        }
    }

    private ResolvedAudio resolveOrGetCachedAudio(String videoId, String query) {
        lastFullAudioError = "";
        String key = (videoId != null && !videoId.isEmpty()) ? ("v:" + videoId) : ("q:" + (query == null ? "" : query.trim().toLowerCase()));
        ResolvedAudio cached = fullAudioCache.get(key);
        if (cached != null && System.currentTimeMillis() < cached.expiresAt) {
            return cached;
        }

        ResolvedAudio resolved = null;
        if (videoId != null && videoId.length() == 11) {
            resolved = resolveYoutubeWithFallback(videoId);
        }
        if (resolved == null && query != null && !query.trim().isEmpty()) {
            List<String> candidates = searchYoutubeVideoIdsNative(query);
            for (String vid : candidates) {
                resolved = resolveYoutubeWithFallback(vid);
                if (resolved != null) break;
            }
            if (candidates.isEmpty() && lastFullAudioError.isEmpty()) {
                lastFullAudioError = "No se encontró video en YouTube";
            }
        }
        if (resolved == null && query != null && !query.trim().isEmpty()) {
            resolved = resolveJioSaavnAudio(query);
        }
        if (resolved != null) {
            lastFullAudioError = "";
            fullAudioCache.put(key, resolved);
        }
        return resolved;
    }

    private File getCachedFullAudioFile(ResolvedAudio audio, String cacheKey) {
        try {
            File dir = new File(getCacheDir(), "fullaudio_cache");
            String safeName = Integer.toHexString(cacheKey.hashCode()) + ".m4a";
            File outFile = new File(dir, safeName);
            if (outFile.exists() && outFile.length() > 50000L && (audio == null || audio.contentLength <= 0L || outFile.length() == audio.contentLength)) {
                return outFile;
            }
        } catch (Exception ignored) {}
        return null;
    }

    private void triggerBackgroundFullAudioCache(final ResolvedAudio audio, final String cacheKey) {
        if (audio == null || cacheKey == null) return;
        if (getCachedFullAudioFile(audio, cacheKey) != null) return;
        if (!activeBackgroundDownloads.add(cacheKey)) return;
        Thread t = new Thread(() -> {
            try {
                downloadFullAudioToCacheFile(audio, cacheKey);
            } catch (Exception ignored) {
            } finally {
                activeBackgroundDownloads.remove(cacheKey);
            }
        });
        t.setDaemon(true);
        t.start();
    }

    private HttpURLConnection openAudioRangeConnection(ResolvedAudio audio, long start, long end, int readTimeoutMs) throws IOException {
        String targetUrl = audio.url;
        boolean isGoogleVideo = targetUrl != null && targetUrl.contains("googlevideo.com");
        if (isGoogleVideo && start >= 0L) {
            String base = targetUrl.replaceAll("([?&])range=[^&]*", "$1").replaceAll("[?&]$", "");
            String sep = base.contains("?") ? "&" : "?";
            targetUrl = end >= start
                    ? (base + sep + "range=" + start + "-" + end)
                    : (base + sep + "range=" + start + "-");
        }
        HttpURLConnection conn = (HttpURLConnection) new URL(targetUrl).openConnection();
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", audio.userAgent);
        if (audio.referer != null && !audio.referer.isEmpty()) conn.setRequestProperty("Referer", audio.referer);
        if (!isGoogleVideo && start >= 0L) {
            conn.setRequestProperty("Range", end >= start ? ("bytes=" + start + "-" + end) : ("bytes=" + start + "-"));
        }
        conn.setConnectTimeout(12000);
        conn.setReadTimeout(readTimeoutMs);
        return conn;
    }

    private File downloadFullAudioToCacheFile(ResolvedAudio audio, String cacheKey) {
        Object lock = cacheKeyLocks.computeIfAbsent(cacheKey, k -> new Object());
        synchronized (lock) {
            try {
                File dir = new File(getCacheDir(), "fullaudio_cache");
                if (!dir.exists()) dir.mkdirs();

                // Limpiar caché viejo (> 30 minutos)
                File[] existing = dir.listFiles();
                if (existing != null) {
                    long cutoff = System.currentTimeMillis() - 30 * 60 * 1000L;
                    for (File f : existing) {
                        if (!f.getName().endsWith(".tmp") && f.lastModified() < cutoff) f.delete();
                    }
                }

                String safeName = Integer.toHexString(cacheKey.hashCode()) + ".m4a";
                File outFile = new File(dir, safeName);
                if (outFile.exists() && outFile.length() > 50000L && (audio.contentLength <= 0L || outFile.length() == audio.contentLength)) {
                    return outFile;
                }

                File tmpFile = new File(dir, safeName + ".tmp");
                if (tmpFile.exists()) tmpFile.delete();

                FileOutputStream fos = new FileOutputStream(tmpFile);
                byte[] buf = new byte[32768];
                long totalDownloaded = 0L;
                boolean isGoogleVideo = audio.url != null && audio.url.contains("googlevideo.com");

                if (audio.contentLength > 0L) {
                    final long chunkSize = isGoogleVideo ? audio.contentLength : 1048576L;
                    long pos = 0L;
                    int stalls = 0;
                    while (pos < audio.contentLength) {
                        long end = Math.min(audio.contentLength - 1L, pos + chunkSize - 1L);
                        boolean stepOk = false;
                        for (int retry = 0; retry < 3 && !stepOk; retry++) {
                            HttpURLConnection conn = null;
                            InputStream is = null;
                            try {
                                conn = openAudioRangeConnection(audio, pos, end, 15000);
                                int code = conn.getResponseCode();
                                if (code >= 400) {
                                    lastFullAudioError = "Chunk HTTP " + code + " at " + pos;
                                    continue;
                                }
                                is = conn.getInputStream();
                                int n;
                                long gotHere = 0L;
                                while ((n = is.read(buf)) != -1) {
                                    fos.write(buf, 0, n);
                                    pos += n;
                                    gotHere += n;
                                    totalDownloaded += n;
                                }
                                if (gotHere > 0L) {
                                    stepOk = true;
                                }
                            } catch (Exception ex) {
                                lastFullAudioError = "Chunk err: " + ex.getMessage();
                            } finally {
                                if (is != null) try { is.close(); } catch (Exception ignored) {}
                                if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
                            }
                        }
                        if (!stepOk || ++stalls > 16) {
                            fos.close();
                            tmpFile.delete();
                            return null;
                        }
                    }
                } else {
                    HttpURLConnection conn = openAudioRangeConnection(audio, -1L, -1L, 15000);
                    int code = conn.getResponseCode();
                    if (code >= 400) {
                        lastFullAudioError = "Direct HTTP " + code;
                        fos.close();
                        tmpFile.delete();
                        return null;
                    }
                    InputStream is = conn.getInputStream();
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        fos.write(buf, 0, n);
                        totalDownloaded += n;
                    }
                    is.close();
                    conn.disconnect();
                }

                fos.flush();
                fos.close();
                if (totalDownloaded < 50000L) {
                    lastFullAudioError = "Archivo muy corto (" + totalDownloaded + " bytes)";
                    tmpFile.delete();
                    return null;
                }
                if (outFile.exists()) outFile.delete();
                if (tmpFile.renameTo(outFile)) return outFile;
                return tmpFile;
            } catch (Exception e) {
                lastFullAudioError = "Cache err: " + e.getMessage();
                return null;
            }
        }
    }

    private WebResourceResponse serveLocalRangeResponse(File file, String mimeType, String rangeHeader, Map<String, String> baseHeaders) throws IOException {
        Map<String, String> headers = new HashMap<>(baseHeaders);
        long fileLen = file.length();
        String mime = (mimeType != null && !mimeType.trim().isEmpty()) ? mimeType.split(";")[0].trim() : "audio/mp4";

        if (rangeHeader == null || !rangeHeader.startsWith("bytes=")) {
            headers.put("Accept-Ranges", "bytes");
            headers.put("Content-Length", String.valueOf(fileLen));
            return new WebResourceResponse(mime, null, 200, "OK", headers, new FileInputStream(file));
        }

        String spec = rangeHeader.substring(6).split(",")[0].trim();
        long start;
        long end;
        if (spec.startsWith("-")) {
            long suffix = Long.parseLong(spec.substring(1));
            start = Math.max(0L, fileLen - suffix);
            end = fileLen - 1L;
        } else {
            String[] parts = spec.split("-", 2);
            start = parts[0].isEmpty() ? 0L : Long.parseLong(parts[0]);
            long reqEnd = (parts.length > 1 && !parts[1].isEmpty()) ? Long.parseLong(parts[1]) : (fileLen - 1L);
            end = Math.min(fileLen - 1L, reqEnd);
        }

        if (start < 0L || start >= fileLen || end < start) {
            headers.put("Content-Range", "bytes */" + fileLen);
            return new WebResourceResponse("text/plain", "UTF-8", 416, "Range Not Satisfiable", headers, new ByteArrayInputStream(new byte[0]));
        }

        final long contentLen = (end - start) + 1L;
        final RandomAccessFile raf = new RandomAccessFile(file, "r");
        raf.seek(start);
        InputStream boundedStream = new InputStream() {
            private long remaining = contentLen;

            @Override
            public int read() throws IOException {
                if (remaining <= 0L) return -1;
                int b = raf.read();
                if (b != -1) remaining--;
                return b;
            }

            @Override
            public int read(byte[] b, int off, int len) throws IOException {
                if (remaining <= 0L) return -1;
                int toRead = (int) Math.min(len, remaining);
                int n = raf.read(b, off, toRead);
                if (n > 0) remaining -= n;
                return n;
            }

            @Override
            public void close() throws IOException {
                raf.close();
            }
        };

        headers.put("Accept-Ranges", "bytes");
        headers.put("Content-Range", "bytes " + start + "-" + end + "/" + fileLen);
        headers.put("Content-Length", String.valueOf(contentLen));
        return new WebResourceResponse(mime, null, 206, "Partial Content", headers, boundedStream);
    }

    private WebResourceResponse handleProxyAudioRequest(Uri uri, Map<String, String> reqHeaders) {
        String targetUrl = uri.getQueryParameter("u");
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
        if (targetUrl == null || (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://"))) {
            return new WebResourceResponse("text/plain", "UTF-8", 400, "Bad Request", headers, new ByteArrayInputStream(new byte[0]));
        }
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(targetUrl).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", CHROME_UA);
            if (reqHeaders != null) {
                for (Map.Entry<String, String> entry : reqHeaders.entrySet()) {
                    if ("range".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                        conn.setRequestProperty("Range", entry.getValue());
                        break;
                    }
                }
            }
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(12000);
            int code = conn.getResponseCode();
            if (code >= 400) {
                try { conn.disconnect(); } catch (Exception ignored) {}
                return new WebResourceResponse("text/plain", "UTF-8", 502, "Upstream Error", headers, new ByteArrayInputStream(new byte[0]));
            }
            String contentType = conn.getContentType();
            String mime = (contentType != null && !contentType.isEmpty()) ? contentType.split(";")[0].trim() : "audio/mp4";
            String cr = conn.getHeaderField("Content-Range");
            if (cr != null) headers.put("Content-Range", cr);
            String cl = conn.getHeaderField("Content-Length");
            if (cl != null) headers.put("Content-Length", cl);
            headers.put("Accept-Ranges", "bytes");
            return new WebResourceResponse(mime, null, code, code == 206 ? "Partial Content" : "OK", headers, conn.getInputStream());
        } catch (Exception e) {
            return new WebResourceResponse("text/plain", "UTF-8", 502, "Proxy Error", headers, new ByteArrayInputStream(new byte[0]));
        }
    }

    private WebResourceResponse handleFullAudioRequest(Uri uri, Map<String, String> reqHeaders) {
        String videoId = uri.getQueryParameter("v");
        String query = uri.getQueryParameter("q");
        String cacheKey = (videoId != null && !videoId.isEmpty()) ? ("v:" + videoId) : ("q:" + (query == null ? "" : query.trim().toLowerCase()));
        ResolvedAudio audio = resolveOrGetCachedAudio(videoId, query);

        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, X-SSpotify-Error");

        if (audio == null) {
            if (!lastFullAudioError.isEmpty()) headers.put("X-SSpotify-Error", lastFullAudioError);
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", headers, new ByteArrayInputStream(lastFullAudioError.getBytes(StandardCharsets.UTF_8)));
        }

        String mime = (audio.mimeType != null && !audio.mimeType.trim().isEmpty()) ? audio.mimeType.split(";")[0].trim() : "audio/mp4";
        String rangeHeader = null;
        if (reqHeaders != null) {
            for (Map.Entry<String, String> entry : reqHeaders.entrySet()) {
                if ("range".equalsIgnoreCase(entry.getKey())) {
                    rangeHeader = entry.getValue();
                    break;
                }
            }
        }

        try {
            // 1. Si la canción ya está en caché local de disco, responder instantáneamente con RandomAccessFile (cero microcortes al skipear)
            File cachedFile = getCachedFullAudioFile(audio, cacheKey);
            if (cachedFile != null && cachedFile.exists()) {
                return serveLocalRangeResponse(cachedFile, mime, rangeHeader, headers);
            }

            // 2. Para YouTube googlevideo, descargar completo en 1 petición ?range=0-(len-1) (~0.2-0.8s) y servir local 100% estable.
            // Esto evita por completo los HTTP 403 en 2do Range/chunk y cortes antes de 1 segundo en Android WebView.
            boolean isGoogleVideo = audio.url != null && audio.url.contains("googlevideo.com");
            if (isGoogleVideo && audio.contentLength > 0L && audio.contentLength <= 35L * 1024L * 1024L) {
                for (int attempt = 0; attempt < 2; attempt++) {
                    if (attempt == 1) {
                        fullAudioCache.remove(cacheKey);
                        ResolvedAudio refreshed = resolveOrGetCachedAudio(videoId, query);
                        if (refreshed == null) break;
                        audio = refreshed;
                        mime = (audio.mimeType != null && !audio.mimeType.trim().isEmpty()) ? audio.mimeType.split(";")[0].trim() : "audio/mp4";
                    }
                    File ytCached = downloadFullAudioToCacheFile(audio, cacheKey);
                    if (ytCached != null && ytCached.exists()) {
                        return serveLocalRangeResponse(ytCached, mime, rangeHeader, headers);
                    }
                }
                headers.put("X-SSpotify-Error", lastFullAudioError);
                return new WebResourceResponse("text/plain", "UTF-8", 502, "Upstream Error", headers, new ByteArrayInputStream(lastFullAudioError.getBytes(StandardCharsets.UTF_8)));
            }

            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                triggerBackgroundFullAudioCache(audio, cacheKey);

                String spec = rangeHeader.substring(6).split(",")[0].trim();
                String[] parts = spec.split("-", 2);
                long start = parts[0].isEmpty() ? 0L : Long.parseLong(parts[0]);
                long reqEnd = (parts.length > 1 && !parts[1].isEmpty()) ? Long.parseLong(parts[1]) : -1L;

                if (audio.contentLength > 0L && start >= audio.contentLength) {
                    headers.put("Content-Range", "bytes */" + audio.contentLength);
                    return new WebResourceResponse("text/plain", "UTF-8", 416, "Range Not Satisfiable", headers, new ByteArrayInputStream(new byte[0]));
                }

                for (int attempt = 0; attempt < 2; attempt++) {
                    if (attempt == 1) {
                        fullAudioCache.remove(cacheKey);
                        ResolvedAudio refreshed = resolveOrGetCachedAudio(videoId, query);
                        if (refreshed == null) break;
                        audio = refreshed;
                        mime = (audio.mimeType != null && !audio.mimeType.trim().isEmpty()) ? audio.mimeType.split(";")[0].trim() : "audio/mp4";
                    }

                    long end = reqEnd;
                    if (audio.contentLength > 0L) {
                        long maxWindowEnd = Math.min(audio.contentLength - 1L, start + 1048576L - 1L);
                        end = (reqEnd >= start && reqEnd < audio.contentLength) ? Math.min(reqEnd, maxWindowEnd) : maxWindowEnd;
                    }

                    HttpURLConnection conn = null;
                    try {
                        conn = openAudioRangeConnection(audio, start, end, 12000);
                        int code = conn.getResponseCode();
                        if (code >= 400) {
                            lastFullAudioError = "Stream range HTTP " + code;
                            try { conn.disconnect(); } catch (Exception ignored) {}
                            continue;
                        }
                        Map<String, String> rangeHeaders = new HashMap<>(headers);
                        String contentRange = conn.getHeaderField("Content-Range");
                        if (contentRange != null) {
                            rangeHeaders.put("Content-Range", contentRange);
                        } else if (audio.contentLength > 0L && end >= start) {
                            rangeHeaders.put("Content-Range", "bytes " + start + "-" + end + "/" + audio.contentLength);
                        }
                        String cl = conn.getHeaderField("Content-Length");
                        if (cl != null) {
                            rangeHeaders.put("Content-Length", cl);
                        } else if (end >= start) {
                            rangeHeaders.put("Content-Length", String.valueOf((end - start) + 1L));
                        }
                        rangeHeaders.put("Accept-Ranges", "bytes");
                        int outCode = (code == 206 || rangeHeaders.containsKey("Content-Range")) ? 206 : 200;
                        return new WebResourceResponse(mime, null, outCode, outCode == 206 ? "Partial Content" : "OK", rangeHeaders, conn.getInputStream());
                    } catch (Exception ioEx) {
                        lastFullAudioError = "Range err: " + ioEx.getMessage();
                        if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
                    }
                }

                File fallbackFile = downloadFullAudioToCacheFile(audio, cacheKey);
                if (fallbackFile != null && fallbackFile.exists()) {
                    return serveLocalRangeResponse(fallbackFile, mime, rangeHeader, headers);
                }
                headers.put("X-SSpotify-Error", lastFullAudioError);
                return new WebResourceResponse("text/plain", "UTF-8", 502, "Upstream Error", headers, new ByteArrayInputStream(lastFullAudioError.getBytes(StandardCharsets.UTF_8)));
            }

            boolean isDownloadRequest = "1".equals(uri.getQueryParameter("dl"));
            if (!isDownloadRequest) {
                triggerBackgroundFullAudioCache(audio, cacheKey);
                HttpURLConnection conn = openAudioRangeConnection(audio, audio.contentLength > 0L ? 0L : -1L, audio.contentLength > 0L ? (audio.contentLength - 1L) : -1L, 12000);
                int code = conn.getResponseCode();
                if (code < 400) {
                    Map<String, String> streamHeaders = new HashMap<>(headers);
                    streamHeaders.put("Accept-Ranges", "bytes");
                    String cl = conn.getHeaderField("Content-Length");
                    if (cl != null) streamHeaders.put("Content-Length", cl);
                    return new WebResourceResponse(mime, null, 200, "OK", streamHeaders, conn.getInputStream());
                }
                try { conn.disconnect(); } catch (Exception ignored) {}
            }

            // Descarga completa verificada a disco antes de entregar el stream a WebView fetch()
            File fullFile = downloadFullAudioToCacheFile(audio, cacheKey);
            if (fullFile == null || !fullFile.exists()) {
                if (!lastFullAudioError.isEmpty()) headers.put("X-SSpotify-Error", lastFullAudioError);
                return new WebResourceResponse("text/plain", "UTF-8", 502, "Download Error", headers, new ByteArrayInputStream(lastFullAudioError.getBytes(StandardCharsets.UTF_8)));
            }
            return serveLocalRangeResponse(fullFile, mime, null, headers);
        } catch (Exception e) {
            lastFullAudioError = "Exception: " + e.getMessage();
            headers.put("X-SSpotify-Error", lastFullAudioError);
            return new WebResourceResponse("text/plain", "UTF-8", 502, "Error", headers, new ByteArrayInputStream(lastFullAudioError.getBytes(StandardCharsets.UTF_8)));
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        checkOtaUpdates(false);
    }

    @Override
    protected void onDestroy() {
        stopOtaScheduler();
        if (activeInstance == this) activeInstance = null;
        try {
            stopService(new Intent(this, MediaPlaybackService.class));
        } catch (Exception ignored) {}
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
