package com.sspotify.app;

import android.annotation.SuppressLint;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Window;
import android.view.WindowManager;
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
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class MainActivity extends AppCompatActivity {
    private static final String DEFAULT_VERSION = "1.5.4";
    private static final String PREFS_NAME = "SSpotifyOta";
    private static final String KEY_OTA_VERSION = "current_ota_version";
    private static final String GITHUB_PKG_URL = "https://raw.githubusercontent.com/iansitooas/SSpotify/main/package.json";
    private static final String GITHUB_INDEX_URL = "https://raw.githubusercontent.com/iansitooas/SSpotify/main/mobile/www/index.html";

    private WebView webView;
    private ScheduledExecutorService otaScheduler;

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

        webView.setBackgroundColor(Color.parseColor("#121212"));
        webView.setWebChromeClient(new WebChromeClient());

        webView.setWebViewClient(new WebViewClientCompat() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }
        });

        // Conectar puente de JavaScript con Android
        webView.addJavascriptInterface(new SSpotifyNativeBridge(), "SSpotifyNative");

        // Cargar versión en vivo si ya se actualizó OTA, o la empaquetada inicial
        loadAppUrl();

        // Control de botón ATRÁS de Android
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });

        // Iniciar comprobador de actualizaciones automáticas en segundo plano (cada 5 minutos)
        startOtaScheduler();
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
