package com.sspotify.app;

import android.annotation.SuppressLint;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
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
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class MainActivity extends AppCompatActivity {
    private static final String DEFAULT_VERSION = "1.5.13";
    private static final String PREFS_NAME = "SSpotifyOta";
    private static final String DRIVE_PREFS_NAME = "SSpotifyDriveAuth";
    private static final String KEY_OTA_VERSION = "current_ota_version";
    private static final String GITHUB_PKG_URL = "https://raw.githubusercontent.com/iansitooas/SSpotify/main/package.json";
    private static final String GITHUB_INDEX_URL = "https://raw.githubusercontent.com/iansitooas/SSpotify/main/mobile/www/index.html";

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

    /**
     * Comprueba y descarga actualizaciones Over-The-Air de SSpotify directamente de GitHub
     * sin necesidad de reinstalar el archivo APK.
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
                                        webView.evaluateJavascript(
                                                "if (window.onOtaUpdateReady) { window.onOtaUpdateReady('" + remoteVersion + "'); }",
                                                null
                                        );
                                    });
                                }
                            }
                        }
                    } else if (manualTrigger) {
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

    @Override
    protected void onResume() {
        super.onResume();
        checkOtaUpdates(false);
    }

    @Override
    protected void onDestroy() {
        stopOtaScheduler();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
