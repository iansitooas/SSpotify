package com.sspotify.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.media.AudioManager;
import android.media.audiofx.LoudnessEnhancer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import androidx.core.app.NotificationCompat;
import androidx.media.app.NotificationCompat.MediaStyle;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;

import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MediaPlaybackService extends Service {
    public static final String CHANNEL_ID = "sspotify_playback_v1";
    public static final int NOTIFICATION_ID = 4102;

    public static final String ACTION_UPDATE = "com.sspotify.app.MEDIA_UPDATE";
    public static final String ACTION_PLAY = "com.sspotify.app.MEDIA_PLAY";
    public static final String ACTION_PAUSE = "com.sspotify.app.MEDIA_PAUSE";
    public static final String ACTION_TOGGLE = "com.sspotify.app.MEDIA_TOGGLE";
    public static final String ACTION_NEXT = "com.sspotify.app.MEDIA_NEXT";
    public static final String ACTION_PREV = "com.sspotify.app.MEDIA_PREV";
    public static final String ACTION_STOP = "com.sspotify.app.MEDIA_STOP";
    public static final String ACTION_PLAY_FILE = "com.sspotify.app.MEDIA_PLAY_FILE";
    public static final String ACTION_NATIVE_PAUSE = "com.sspotify.app.NATIVE_PAUSE";
    public static final String ACTION_NATIVE_RESUME = "com.sspotify.app.NATIVE_RESUME";
    public static final String ACTION_NATIVE_SEEK = "com.sspotify.app.NATIVE_SEEK";
    public static final String ACTION_SET_NORM = "com.sspotify.app.NATIVE_SET_NORM";

    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_ART_URL = "artUrl";
    public static final String EXTRA_IS_PLAYING = "isPlaying";
    public static final String EXTRA_POSITION_MS = "positionMs";
    public static final String EXTRA_DURATION_MS = "durationMs";
    public static final String EXTRA_FILE_PATH = "filePath";
    public static final String EXTRA_URL = "url";
    public static final String EXTRA_SEQ = "seq";
    public static final String EXTRA_VOLUME = "volume";
    public static final String EXTRA_BOOST_MB = "boostMb";
    public static final String EXTRA_NORM_ENABLED = "normEnabled";

    private MediaSessionCompat mediaSession;
    private NotificationManager notificationManager;
    private PowerManager.WakeLock wakeLock;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private ExoPlayer exoPlayer;
    private LoudnessEnhancer loudnessEnhancer;
    private int currentAudioSessionId = 0;
    private boolean hasNativePlayer = false;
    private long currentSeq = 0L;

    private String currentTitle = "SSpotify";
    private String currentArtist = "Listo para reproducir";
    private String currentArtUrl = "";
    private Bitmap currentBitmap;
    private Bitmap defaultBitmap;
    private boolean currentIsPlaying = false;
    private long currentPositionMs = 0L;
    private long currentDurationMs = 0L;
    private boolean foregroundActive = false;

    private boolean normEnabled = true;
    private float normVolume = 0.78f;
    private int normBoostMb = 0;
    private long lastSessionSyncMs = 0L;

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            if (hasNativePlayer && exoPlayer != null) {
                try {
                    int state = exoPlayer.getPlaybackState();
                    boolean playingNow = exoPlayer.isPlaying() || (exoPlayer.getPlayWhenReady() && state == Player.STATE_BUFFERING);
                    long pos = Math.max(0L, exoPlayer.getCurrentPosition());
                    long rawDur = exoPlayer.getDuration();
                    if (rawDur != C.TIME_UNSET && rawDur > 0L) currentDurationMs = rawDur;
                    currentIsPlaying = playingNow;
                    currentPositionMs = pos;

                    MainActivity.dispatchPlaybackStateToWeb(currentSeq, playingNow, pos, currentDurationMs, playingNow ? "playing" : "paused", "");
                    long now = System.currentTimeMillis();
                    if (now - lastSessionSyncMs >= 1800L) {
                        lastSessionSyncMs = now;
                        updateMediaSessionState();
                    }
                    if (playingNow && state != Player.STATE_ENDED && state != Player.STATE_IDLE) {
                        mainHandler.postDelayed(this, 250L);
                    }
                } catch (Exception ignored) {}
            }
        }
    };

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                if (hasNativePlayer) {
                    pauseNativePlayback();
                } else {
                    MainActivity.dispatchMediaActionToWeb("pause", -1L);
                }
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        notificationManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        defaultBitmap = BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
        createNotificationChannel();

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SSpotify:MediaWakeLock");
            wakeLock.setReferenceCounted(false);
        }

        mediaSession = new MediaSessionCompat(this, "SSpotifyMediaSession");
        mediaSession.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                if (hasNativePlayer) resumeNativePlayback();
                else MainActivity.dispatchMediaActionToWeb("play", -1L);
            }

            @Override
            public void onPause() {
                if (hasNativePlayer) pauseNativePlayback();
                else MainActivity.dispatchMediaActionToWeb("pause", -1L);
            }

            @Override
            public void onSkipToNext() {
                MainActivity.dispatchMediaActionToWeb("next", -1L);
            }

            @Override
            public void onSkipToPrevious() {
                if (hasNativePlayer && exoPlayer != null && exoPlayer.getCurrentPosition() > 3000L) {
                    seekNativePlayback(0L);
                    return;
                }
                MainActivity.dispatchMediaActionToWeb("prev", -1L);
            }

            @Override
            public void onSeekTo(long pos) {
                currentPositionMs = Math.max(0L, pos);
                if (hasNativePlayer) {
                    seekNativePlayback(currentPositionMs);
                } else {
                    updateMediaSessionState();
                    MainActivity.dispatchMediaActionToWeb("seek", currentPositionMs);
                }
            }

            @Override
            public void onStop() {
                if (hasNativePlayer) releaseNativePlayer();
                MainActivity.dispatchMediaActionToWeb("stop", -1L);
                stopPlaybackNotification();
            }
        });
        mediaSession.setActive(true);

        try {
            registerReceiver(noisyReceiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
        } catch (Exception ignored) {}
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && notificationManager != null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Reproducción de música",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Controles flotantes de reproducción estilo Spotify");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            notificationManager.createNotificationChannel(channel);
        }
    }

    private void ensureExoPlayer() {
        if (exoPlayer != null) return;
        exoPlayer = new ExoPlayer.Builder(this).build();
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build();
        exoPlayer.setAudioAttributes(attrs, true);
        exoPlayer.setWakeMode(C.WAKE_MODE_LOCAL);
        exoPlayer.setHandleAudioBecomingNoisy(true);

        exoPlayer.addListener(new Player.Listener() {
            @Override
            public void onAudioSessionIdChanged(int audioSessionId) {
                attachLoudnessEnhancer(audioSessionId);
            }

            @Override
            public void onPlaybackStateChanged(int playbackState) {
                if (!hasNativePlayer || exoPlayer == null) return;
                long rawDur = exoPlayer.getDuration();
                if (rawDur != C.TIME_UNSET && rawDur > 0L) {
                    currentDurationMs = rawDur;
                }
                if (playbackState == Player.STATE_READY) {
                    applyVolumeAndLoudness();
                    currentPositionMs = Math.max(0L, exoPlayer.getCurrentPosition());
                    currentIsPlaying = exoPlayer.getPlayWhenReady();
                    updateMediaSessionMetadata();
                    updateMediaSessionState();
                    postNotification();
                    if (currentIsPlaying) {
                        mainHandler.removeCallbacks(progressRunnable);
                        mainHandler.post(progressRunnable);
                    }
                } else if (playbackState == Player.STATE_ENDED) {
                    mainHandler.removeCallbacks(progressRunnable);
                    currentIsPlaying = false;
                    currentPositionMs = currentDurationMs;
                    setWakeLockHeld(false);
                    updateMediaSessionState();
                    postNotification();
                    MainActivity.dispatchPlaybackStateToWeb(currentSeq, false, currentPositionMs, currentDurationMs, "completed", "");
                }
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                if (!hasNativePlayer || exoPlayer == null) return;
                int state = exoPlayer.getPlaybackState();
                boolean effective = isPlaying || (exoPlayer.getPlayWhenReady() && state == Player.STATE_BUFFERING);
                currentIsPlaying = effective;
                currentPositionMs = Math.max(0L, exoPlayer.getCurrentPosition());
                setWakeLockHeld(effective);
                updateMediaSessionState();
                postNotification();
                MainActivity.dispatchPlaybackStateToWeb(currentSeq, effective, currentPositionMs, currentDurationMs, effective ? "playing" : "paused", "");
                if (effective) {
                    mainHandler.removeCallbacks(progressRunnable);
                    mainHandler.postDelayed(progressRunnable, 250L);
                } else if (state != Player.STATE_BUFFERING) {
                    mainHandler.removeCallbacks(progressRunnable);
                }
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                if (!hasNativePlayer) return;
                mainHandler.removeCallbacks(progressRunnable);
                currentIsPlaying = false;
                setWakeLockHeld(false);
                updateMediaSessionState();
                postNotification();
                String msg = error.getErrorCodeName() + (error.getMessage() != null ? (": " + error.getMessage()) : "");
                MainActivity.dispatchPlaybackStateToWeb(currentSeq, false, currentPositionMs, currentDurationMs, "error", msg);
            }
        });
    }

    private void attachLoudnessEnhancer(int audioSessionId) {
        if (audioSessionId == C.AUDIO_SESSION_ID_UNSET || audioSessionId == 0) return;
        if (currentAudioSessionId == audioSessionId && loudnessEnhancer != null) {
            applyVolumeAndLoudness();
            return;
        }
        if (loudnessEnhancer != null) {
            try { loudnessEnhancer.release(); } catch (Exception ignored) {}
            loudnessEnhancer = null;
        }
        currentAudioSessionId = audioSessionId;
        try {
            loudnessEnhancer = new LoudnessEnhancer(audioSessionId);
        } catch (Throwable ignored) {
            loudnessEnhancer = null;
        }
        applyVolumeAndLoudness();
    }

    private void setWakeLockHeld(boolean hold) {
        try {
            if (hold) {
                if (wakeLock != null && !wakeLock.isHeld()) {
                    wakeLock.acquire(4 * 60 * 60 * 1000L);
                }
            } else {
                if (wakeLock != null && wakeLock.isHeld()) {
                    wakeLock.release();
                }
            }
        } catch (Exception ignored) {}
    }

    private void applyVolumeAndLoudness() {
        if (exoPlayer != null) {
            try {
                float vol = normEnabled ? Math.max(0.28f, Math.min(1.0f, normVolume)) : 1.0f;
                exoPlayer.setVolume(vol);
            } catch (Exception ignored) {}
        }
        if (loudnessEnhancer != null) {
            try {
                if (normEnabled && normBoostMb > 0) {
                    loudnessEnhancer.setTargetGain(Math.min(900, normBoostMb));
                    loudnessEnhancer.setEnabled(true);
                } else {
                    loudnessEnhancer.setEnabled(false);
                }
            } catch (Exception ignored) {}
        }
    }

    private void releaseNativePlayer() {
        mainHandler.removeCallbacks(progressRunnable);
        if (loudnessEnhancer != null) {
            try { loudnessEnhancer.release(); } catch (Exception ignored) {}
            loudnessEnhancer = null;
        }
        currentAudioSessionId = 0;
        if (exoPlayer != null) {
            try { exoPlayer.stop(); } catch (Exception ignored) {}
            try { exoPlayer.release(); } catch (Exception ignored) {}
            exoPlayer = null;
        }
    }

    private void startNativeSource(final long seq, final String filePath, final String url) {
        hasNativePlayer = true;
        currentSeq = seq;
        mainHandler.removeCallbacks(progressRunnable);

        Uri targetUri = null;
        if (filePath != null && !filePath.isEmpty()) {
            File f = new File(filePath);
            if (f.exists() && f.length() > 8192L) {
                targetUri = Uri.fromFile(f);
            }
        }
        if (targetUri == null && url != null && !url.isEmpty()) {
            targetUri = Uri.parse(url);
        }
        if (targetUri == null) {
            currentIsPlaying = false;
            MainActivity.dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", "Fuente de audio vacía");
            return;
        }

        try {
            ensureExoPlayer();
            applyVolumeAndLoudness();
            exoPlayer.stop();
            exoPlayer.clearMediaItems();
            exoPlayer.setMediaItem(MediaItem.fromUri(targetUri));
            exoPlayer.prepare();
            exoPlayer.setPlayWhenReady(true);
            currentIsPlaying = true;
            setWakeLockHeld(true);
            updateMediaSessionMetadata();
            updateMediaSessionState();
            postNotification();
            mainHandler.postDelayed(progressRunnable, 250L);
        } catch (Exception e) {
            currentIsPlaying = false;
            MainActivity.dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", "Error ExoPlayer: " + e.getMessage());
        }
    }

    private void pauseNativePlayback() {
        mainHandler.removeCallbacks(progressRunnable);
        if (exoPlayer != null) {
            try {
                exoPlayer.pause();
                currentPositionMs = Math.max(0L, exoPlayer.getCurrentPosition());
            } catch (Exception ignored) {}
        }
        currentIsPlaying = false;
        setWakeLockHeld(false);
        updateMediaSessionState();
        postNotification();
        MainActivity.dispatchPlaybackStateToWeb(currentSeq, false, currentPositionMs, currentDurationMs, "paused", "");
    }

    private void resumeNativePlayback() {
        if (exoPlayer != null && exoPlayer.getMediaItemCount() > 0) {
            try {
                applyVolumeAndLoudness();
                exoPlayer.play();
                currentIsPlaying = true;
                currentPositionMs = Math.max(0L, exoPlayer.getCurrentPosition());
                setWakeLockHeld(true);
                updateMediaSessionState();
                postNotification();
                MainActivity.dispatchPlaybackStateToWeb(currentSeq, true, currentPositionMs, currentDurationMs, "playing", "");
                mainHandler.removeCallbacks(progressRunnable);
                mainHandler.postDelayed(progressRunnable, 250L);
            } catch (Exception ignored) {}
        } else {
            MainActivity.dispatchMediaActionToWeb("play", -1L);
        }
    }

    private void seekNativePlayback(long posMs) {
        long clamped = Math.max(0L, posMs);
        currentPositionMs = clamped;
        if (exoPlayer != null) {
            try {
                long rawDur = exoPlayer.getDuration();
                long dur = (rawDur != C.TIME_UNSET && rawDur > 0L) ? rawDur : currentDurationMs;
                long maxSafe = dur > 300L ? (dur - 150L) : dur;
                long target = maxSafe > 0L ? Math.min(clamped, maxSafe) : clamped;
                exoPlayer.seekTo(target);
                currentPositionMs = target;
            } catch (Exception ignored) {}
        }
        updateMediaSessionState();
        MainActivity.dispatchPlaybackStateToWeb(currentSeq, currentIsPlaying, currentPositionMs, currentDurationMs, currentIsPlaying ? "playing" : "paused", "");
    }

    private void updateMetadataExtras(Intent intent) {
        String t = intent.getStringExtra(EXTRA_TITLE);
        String a = intent.getStringExtra(EXTRA_ARTIST);
        String art = intent.getStringExtra(EXTRA_ART_URL);
        if (t != null && !t.isEmpty()) currentTitle = t;
        if (a != null && !a.isEmpty()) currentArtist = a;
        String safeArt = art == null ? "" : art.trim();
        if (!safeArt.equals(currentArtUrl)) {
            currentArtUrl = safeArt;
            currentBitmap = null;
            if (!safeArt.isEmpty()) {
                fetchArtworkAsync(safeArt);
            }
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        String action = intent.getAction();
        if (action == null) action = ACTION_UPDATE;

        switch (action) {
            case ACTION_PLAY_FILE:
                updateMetadataExtras(intent);
                normVolume = intent.getFloatExtra(EXTRA_VOLUME, 0.78f);
                normBoostMb = intent.getIntExtra(EXTRA_BOOST_MB, 0);
                normEnabled = intent.getBooleanExtra(EXTRA_NORM_ENABLED, true);
                currentPositionMs = 0L;
                currentDurationMs = Math.max(0L, intent.getLongExtra(EXTRA_DURATION_MS, 0L));
                currentIsPlaying = true;
                updateMediaSessionMetadata();
                updateMediaSessionState();
                postNotification();
                startNativeSource(
                        intent.getLongExtra(EXTRA_SEQ, 0L),
                        intent.getStringExtra(EXTRA_FILE_PATH),
                        intent.getStringExtra(EXTRA_URL)
                );
                return START_STICKY;

            case ACTION_NATIVE_PAUSE:
                pauseNativePlayback();
                return START_STICKY;

            case ACTION_NATIVE_RESUME:
                resumeNativePlayback();
                return START_STICKY;

            case ACTION_NATIVE_SEEK:
                seekNativePlayback(intent.getLongExtra(EXTRA_POSITION_MS, 0L));
                return START_STICKY;

            case ACTION_SET_NORM:
                normEnabled = intent.getBooleanExtra(EXTRA_NORM_ENABLED, normEnabled);
                if (intent.hasExtra(EXTRA_VOLUME)) normVolume = intent.getFloatExtra(EXTRA_VOLUME, normVolume);
                if (intent.hasExtra(EXTRA_BOOST_MB)) normBoostMb = intent.getIntExtra(EXTRA_BOOST_MB, normBoostMb);
                applyVolumeAndLoudness();
                return START_STICKY;

            case ACTION_PLAY:
                if (hasNativePlayer) {
                    resumeNativePlayback();
                } else {
                    currentIsPlaying = true;
                    postNotification();
                    MainActivity.dispatchMediaActionToWeb("play", -1L);
                }
                return START_STICKY;

            case ACTION_PAUSE:
                if (hasNativePlayer) {
                    pauseNativePlayback();
                } else {
                    currentIsPlaying = false;
                    postNotification();
                    MainActivity.dispatchMediaActionToWeb("pause", -1L);
                }
                return START_STICKY;

            case ACTION_TOGGLE:
                if (hasNativePlayer) {
                    if (currentIsPlaying) pauseNativePlayback();
                    else resumeNativePlayback();
                } else {
                    currentIsPlaying = !currentIsPlaying;
                    postNotification();
                    MainActivity.dispatchMediaActionToWeb("toggle", -1L);
                }
                return START_STICKY;

            case ACTION_NEXT:
                MainActivity.dispatchMediaActionToWeb("next", -1L);
                return START_STICKY;

            case ACTION_PREV:
                if (hasNativePlayer && exoPlayer != null && exoPlayer.getCurrentPosition() > 3000L) {
                    seekNativePlayback(0L);
                    return START_STICKY;
                }
                MainActivity.dispatchMediaActionToWeb("prev", -1L);
                return START_STICKY;

            case ACTION_STOP:
                if (hasNativePlayer) {
                    releaseNativePlayer();
                }
                MainActivity.dispatchMediaActionToWeb("pause", -1L);
                stopPlaybackNotification();
                return START_NOT_STICKY;

            case ACTION_UPDATE:
            default:
                updateMetadataExtras(intent);
                if (!hasNativePlayer) {
                    currentIsPlaying = intent.getBooleanExtra(EXTRA_IS_PLAYING, currentIsPlaying);
                    currentPositionMs = Math.max(0L, intent.getLongExtra(EXTRA_POSITION_MS, currentPositionMs));
                    currentDurationMs = Math.max(0L, intent.getLongExtra(EXTRA_DURATION_MS, currentDurationMs));
                    setWakeLockHeld(currentIsPlaying);
                }
                updateMediaSessionMetadata();
                updateMediaSessionState();
                postNotification();
                return START_STICKY;
        }
    }

    private void fetchArtworkAsync(final String urlStr) {
        Thread th = new Thread(() -> {
            Bitmap loaded = null;
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(7000);
                conn.setReadTimeout(7000);
                if (conn.getResponseCode() < 400) {
                    InputStream is = conn.getInputStream();
                    Bitmap raw = BitmapFactory.decodeStream(is);
                    is.close();
                    if (raw != null) {
                        int maxDim = 512;
                        if (raw.getWidth() > maxDim || raw.getHeight() > maxDim) {
                            float scale = Math.min((float) maxDim / raw.getWidth(), (float) maxDim / raw.getHeight());
                            loaded = Bitmap.createScaledBitmap(raw, Math.max(1, Math.round(raw.getWidth() * scale)), Math.max(1, Math.round(raw.getHeight() * scale)), true);
                            if (loaded != raw) raw.recycle();
                        } else {
                            loaded = raw;
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
            }

            if (loaded != null && urlStr.equals(currentArtUrl)) {
                currentBitmap = loaded;
                updateMediaSessionMetadata();
                postNotification();
            }
        });
        th.setDaemon(true);
        th.start();
    }

    private void updateMediaSessionMetadata() {
        if (mediaSession == null) return;
        Bitmap art = currentBitmap != null ? currentBitmap : defaultBitmap;
        MediaMetadataCompat.Builder meta = new MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
                .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "SSpotify");
        if (currentDurationMs > 0L) {
            meta.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationMs);
        }
        if (art != null) {
            meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art);
            meta.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, art);
        }
        mediaSession.setMetadata(meta.build());
    }

    private void updateMediaSessionState() {
        if (mediaSession == null) return;
        long actions = PlaybackStateCompat.ACTION_PLAY
                | PlaybackStateCompat.ACTION_PAUSE
                | PlaybackStateCompat.ACTION_PLAY_PAUSE
                | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
                | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS
                | PlaybackStateCompat.ACTION_SEEK_TO
                | PlaybackStateCompat.ACTION_STOP;
        int state = currentIsPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED;
        float speed = currentIsPlaying ? 1.0f : 0.0f;
        PlaybackStateCompat playbackState = new PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(state, currentPositionMs, speed)
                .build();
        mediaSession.setPlaybackState(playbackState);
    }

    private PendingIntent buildServiceAction(String action, int reqCode) {
        Intent i = new Intent(this, MediaPlaybackService.class);
        i.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        return PendingIntent.getService(this, reqCode, i, flags);
    }

    private void postNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        PendingIntent prevIntent = buildServiceAction(ACTION_PREV, 1);
        PendingIntent toggleIntent = buildServiceAction(ACTION_TOGGLE, 2);
        PendingIntent nextIntent = buildServiceAction(ACTION_NEXT, 3);
        PendingIntent stopIntent = buildServiceAction(ACTION_STOP, 4);

        Bitmap largeIcon = currentBitmap != null ? currentBitmap : defaultBitmap;
        int playPauseIcon = currentIsPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play;
        String playPauseLabel = currentIsPlaying ? "Pausar" : "Reproducir";

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setLargeIcon(largeIcon)
                .setContentTitle(currentTitle)
                .setContentText(currentArtist)
                .setSubText("SSpotify")
                .setContentIntent(contentIntent)
                .setDeleteIntent(stopIntent)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true)
                .setOngoing(currentIsPlaying)
                .setColorized(true)
                .setColor(Color.parseColor("#121212"))
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .addAction(android.R.drawable.ic_media_previous, "Anterior", prevIntent)
                .addAction(playPauseIcon, playPauseLabel, toggleIntent)
                .addAction(android.R.drawable.ic_media_next, "Siguiente", nextIntent)
                .setStyle(new MediaStyle()
                        .setMediaSession(mediaSession.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2)
                        .setShowCancelButton(true)
                        .setCancelButtonIntent(stopIntent));

        Notification notification = builder.build();
        if (currentIsPlaying) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundActive = true;
        } else {
            if (!foregroundActive) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIFICATION_ID, notification);
                }
                foregroundActive = true;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_DETACH);
            } else {
                stopForeground(false);
            }
            foregroundActive = false;
            if (notificationManager != null) {
                notificationManager.notify(NOTIFICATION_ID, notification);
            }
        }
    }

    private void stopPlaybackNotification() {
        mainHandler.removeCallbacks(progressRunnable);
        releaseNativePlayer();
        setWakeLockHeld(false);
        foregroundActive = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        if (notificationManager != null) {
            notificationManager.cancel(NOTIFICATION_ID);
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        mainHandler.removeCallbacks(progressRunnable);
        releaseNativePlayer();
        setWakeLockHeld(false);
        try { unregisterReceiver(noisyReceiver); } catch (Exception ignored) {}
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
