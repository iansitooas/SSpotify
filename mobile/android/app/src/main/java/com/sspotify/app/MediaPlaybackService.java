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
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.audiofx.LoudnessEnhancer;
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
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private PowerManager.WakeLock wakeLock;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private MediaPlayer mediaPlayer;
    private LoudnessEnhancer loudnessEnhancer;
    private boolean hasNativePlayer = false;
    private boolean isPrepared = false;
    private long currentSeq = 0L;
    private long pendingSeekMs = -1L;
    private boolean pausedByTransientFocus = false;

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
            if (hasNativePlayer && mediaPlayer != null && isPrepared) {
                try {
                    boolean playingNow = mediaPlayer.isPlaying();
                    long pos = Math.max(0L, mediaPlayer.getCurrentPosition());
                    long dur = Math.max(0L, mediaPlayer.getDuration());
                    currentIsPlaying = playingNow;
                    currentPositionMs = pos;
                    if (dur > 0L) currentDurationMs = dur;

                    MainActivity.dispatchPlaybackStateToWeb(currentSeq, playingNow, pos, currentDurationMs, playingNow ? "playing" : "paused", "");
                    long now = System.currentTimeMillis();
                    if (now - lastSessionSyncMs >= 1800L) {
                        lastSessionSyncMs = now;
                        updateMediaSessionState();
                    }
                    if (playingNow) {
                        mainHandler.postDelayed(this, 250L);
                    }
                } catch (Exception ignored) {}
            }
        }
    };

    private final AudioManager.OnAudioFocusChangeListener audioFocusListener = focusChange -> {
        if (!hasNativePlayer || mediaPlayer == null || !isPrepared) return;
        try {
            if (focusChange == AudioManager.AUDIOFOCUS_LOSS) {
                pausedByTransientFocus = false;
                pauseNativePlayback();
            } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                if (mediaPlayer.isPlaying()) {
                    pausedByTransientFocus = true;
                    pauseNativePlayback();
                }
            } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                float base = normEnabled ? normVolume : 1.0f;
                mediaPlayer.setVolume(base * 0.25f, base * 0.25f);
            } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
                applyVolumeAndLoudness();
                if (pausedByTransientFocus) {
                    pausedByTransientFocus = false;
                    resumeNativePlayback();
                }
            }
        } catch (Exception ignored) {}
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
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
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
                if (hasNativePlayer) {
                    resumeNativePlayback();
                } else {
                    MainActivity.dispatchMediaActionToWeb("play", -1L);
                }
            }

            @Override
            public void onPause() {
                if (hasNativePlayer) {
                    pauseNativePlayback();
                } else {
                    MainActivity.dispatchMediaActionToWeb("pause", -1L);
                }
            }

            @Override
            public void onSkipToNext() {
                MainActivity.dispatchMediaActionToWeb("next", -1L);
            }

            @Override
            public void onSkipToPrevious() {
                if (hasNativePlayer && isPrepared && mediaPlayer != null) {
                    try {
                        if (mediaPlayer.getCurrentPosition() > 3000) {
                            seekNativePlayback(0L);
                            return;
                        }
                    } catch (Exception ignored) {}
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
                if (hasNativePlayer) {
                    releaseNativePlayer();
                }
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

    private boolean requestNativeAudioFocus() {
        if (audioManager == null) return true;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (audioFocusRequest == null) {
                    AudioAttributes attrs = new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build();
                    audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                            .setAudioAttributes(attrs)
                            .setWillPauseWhenDucked(false)
                            .setOnAudioFocusChangeListener(audioFocusListener)
                            .build();
                }
                return audioManager.requestAudioFocus(audioFocusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
            } else {
                return audioManager.requestAudioFocus(audioFocusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
            }
        } catch (Exception ignored) {
            return true;
        }
    }

    private void abandonNativeAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
                audioManager.abandonAudioFocusRequest(audioFocusRequest);
            } else {
                audioManager.abandonAudioFocus(audioFocusListener);
            }
        } catch (Exception ignored) {}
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
        if (mediaPlayer == null) return;
        try {
            float vol = normEnabled ? Math.max(0.28f, Math.min(1.0f, normVolume)) : 1.0f;
            mediaPlayer.setVolume(vol, vol);
        } catch (Exception ignored) {}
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
        isPrepared = false;
        if (loudnessEnhancer != null) {
            try { loudnessEnhancer.release(); } catch (Exception ignored) {}
            loudnessEnhancer = null;
        }
        if (mediaPlayer != null) {
            try { mediaPlayer.reset(); } catch (Exception ignored) {}
            try { mediaPlayer.release(); } catch (Exception ignored) {}
            mediaPlayer = null;
        }
    }

    private void startNativeSource(final long seq, final String filePath, final String url) {
        hasNativePlayer = true;
        currentSeq = seq;
        pendingSeekMs = -1L;
        pausedByTransientFocus = false;
        releaseNativePlayer();

        final String source = (filePath != null && !filePath.isEmpty()) ? filePath : url;
        if (source == null || source.isEmpty()) {
            currentIsPlaying = false;
            MainActivity.dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", "Fuente de audio vacía");
            return;
        }

        try {
            final MediaPlayer mp = new MediaPlayer();
            mediaPlayer = mp;
            mp.setWakeMode(getApplicationContext(), PowerManager.PARTIAL_WAKE_LOCK);
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build());
            mp.setDataSource(source);

            mp.setOnPreparedListener(player -> {
                if (seq != currentSeq || player != mediaPlayer) return;
                isPrepared = true;
                currentDurationMs = Math.max(0L, player.getDuration());
                try {
                    loudnessEnhancer = new LoudnessEnhancer(player.getAudioSessionId());
                } catch (Throwable ignored) {
                    loudnessEnhancer = null;
                }
                applyVolumeAndLoudness();

                if (pendingSeekMs >= 0L) {
                    try {
                        player.seekTo((int) Math.min(pendingSeekMs, Math.max(0L, currentDurationMs - 150L)));
                    } catch (Exception ignored) {}
                    pendingSeekMs = -1L;
                }

                requestNativeAudioFocus();
                player.start();
                currentIsPlaying = true;
                currentPositionMs = Math.max(0L, player.getCurrentPosition());
                setWakeLockHeld(true);
                updateMediaSessionMetadata();
                updateMediaSessionState();
                postNotification();
                MainActivity.dispatchPlaybackStateToWeb(seq, true, currentPositionMs, currentDurationMs, "playing", "");
                mainHandler.removeCallbacks(progressRunnable);
                mainHandler.postDelayed(progressRunnable, 250L);
            });

            mp.setOnCompletionListener(player -> {
                if (seq != currentSeq || player != mediaPlayer) return;
                mainHandler.removeCallbacks(progressRunnable);
                currentIsPlaying = false;
                currentPositionMs = currentDurationMs;
                setWakeLockHeld(false);
                updateMediaSessionState();
                postNotification();
                MainActivity.dispatchPlaybackStateToWeb(seq, false, currentPositionMs, currentDurationMs, "completed", "");
            });

            mp.setOnErrorListener((player, what, extra) -> {
                if (seq != currentSeq || player != mediaPlayer) return true;
                mainHandler.removeCallbacks(progressRunnable);
                isPrepared = false;
                currentIsPlaying = false;
                setWakeLockHeld(false);
                updateMediaSessionState();
                postNotification();
                MainActivity.dispatchPlaybackStateToWeb(seq, false, currentPositionMs, currentDurationMs, "error", "MediaPlayer error (" + what + "," + extra + ")");
                return true;
            });

            mp.prepareAsync();
        } catch (Exception e) {
            releaseNativePlayer();
            currentIsPlaying = false;
            MainActivity.dispatchPlaybackStateToWeb(seq, false, 0L, 0L, "error", "Error reproductor nativo: " + e.getMessage());
        }
    }

    private void pauseNativePlayback() {
        mainHandler.removeCallbacks(progressRunnable);
        if (mediaPlayer != null && isPrepared) {
            try {
                if (mediaPlayer.isPlaying()) mediaPlayer.pause();
                currentPositionMs = Math.max(0L, mediaPlayer.getCurrentPosition());
            } catch (Exception ignored) {}
        }
        currentIsPlaying = false;
        setWakeLockHeld(false);
        updateMediaSessionState();
        postNotification();
        MainActivity.dispatchPlaybackStateToWeb(currentSeq, false, currentPositionMs, currentDurationMs, "paused", "");
    }

    private void resumeNativePlayback() {
        if (mediaPlayer != null && isPrepared) {
            try {
                requestNativeAudioFocus();
                applyVolumeAndLoudness();
                mediaPlayer.start();
                currentIsPlaying = true;
                currentPositionMs = Math.max(0L, mediaPlayer.getCurrentPosition());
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
        if (mediaPlayer != null && isPrepared) {
            try {
                long maxSafe = currentDurationMs > 300L ? (currentDurationMs - 150L) : currentDurationMs;
                long target = maxSafe > 0L ? Math.min(clamped, maxSafe) : clamped;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    mediaPlayer.seekTo(target, MediaPlayer.SEEK_CLOSEST);
                } else {
                    mediaPlayer.seekTo((int) target);
                }
                currentPositionMs = target;
            } catch (Exception ignored) {}
        } else {
            pendingSeekMs = clamped;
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
                if (hasNativePlayer && isPrepared && mediaPlayer != null) {
                    try {
                        if (mediaPlayer.getCurrentPosition() > 3000) {
                            seekNativePlayback(0L);
                            return START_STICKY;
                        }
                    } catch (Exception ignored) {}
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
        abandonNativeAudioFocus();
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
        abandonNativeAudioFocus();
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
