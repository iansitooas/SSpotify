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
import android.os.Build;
import android.os.IBinder;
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

    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_ART_URL = "artUrl";
    public static final String EXTRA_IS_PLAYING = "isPlaying";
    public static final String EXTRA_POSITION_MS = "positionMs";
    public static final String EXTRA_DURATION_MS = "durationMs";

    private MediaSessionCompat mediaSession;
    private NotificationManager notificationManager;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private PowerManager.WakeLock wakeLock;

    private String currentTitle = "SSpotify";
    private String currentArtist = "Listo para reproducir";
    private String currentArtUrl = "";
    private Bitmap currentBitmap;
    private Bitmap defaultBitmap;
    private boolean currentIsPlaying = false;
    private long currentPositionMs = 0L;
    private long currentDurationMs = 0L;
    private boolean foregroundActive = false;

    private final AudioManager.OnAudioFocusChangeListener focusChangeListener = focusChange -> {
        if (focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            MainActivity.dispatchMediaActionToWeb("pause", -1L);
        }
    };

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                MainActivity.dispatchMediaActionToWeb("pause", -1L);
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
                MainActivity.dispatchMediaActionToWeb("play", -1L);
            }

            @Override
            public void onPause() {
                MainActivity.dispatchMediaActionToWeb("pause", -1L);
            }

            @Override
            public void onSkipToNext() {
                MainActivity.dispatchMediaActionToWeb("next", -1L);
            }

            @Override
            public void onSkipToPrevious() {
                MainActivity.dispatchMediaActionToWeb("prev", -1L);
            }

            @Override
            public void onSeekTo(long pos) {
                currentPositionMs = Math.max(0L, pos);
                updateMediaSessionState();
                MainActivity.dispatchMediaActionToWeb("seek", currentPositionMs);
            }

            @Override
            public void onStop() {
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

    private void requestFocusAndWakeLock(boolean playing) {
        try {
            if (playing) {
                if (audioManager != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        if (audioFocusRequest == null) {
                            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                                    .setAudioAttributes(new AudioAttributes.Builder()
                                            .setUsage(AudioAttributes.USAGE_MEDIA)
                                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                                            .build())
                                    .setOnAudioFocusChangeListener(focusChangeListener)
                                    .build();
                        }
                        audioManager.requestAudioFocus(audioFocusRequest);
                    } else {
                        audioManager.requestAudioFocus(focusChangeListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
                    }
                }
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

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_NOT_STICKY;
        String action = intent.getAction();
        if (action == null) action = ACTION_UPDATE;

        switch (action) {
            case ACTION_PLAY:
                currentIsPlaying = true;
                postNotification();
                MainActivity.dispatchMediaActionToWeb("play", -1L);
                return START_STICKY;
            case ACTION_PAUSE:
                currentIsPlaying = false;
                postNotification();
                MainActivity.dispatchMediaActionToWeb("pause", -1L);
                return START_STICKY;
            case ACTION_TOGGLE:
                currentIsPlaying = !currentIsPlaying;
                postNotification();
                MainActivity.dispatchMediaActionToWeb("toggle", -1L);
                return START_STICKY;
            case ACTION_NEXT:
                currentIsPlaying = true;
                postNotification();
                MainActivity.dispatchMediaActionToWeb("next", -1L);
                return START_STICKY;
            case ACTION_PREV:
                currentIsPlaying = true;
                postNotification();
                MainActivity.dispatchMediaActionToWeb("prev", -1L);
                return START_STICKY;
            case ACTION_STOP:
                MainActivity.dispatchMediaActionToWeb("pause", -1L);
                stopPlaybackNotification();
                return START_NOT_STICKY;
            case ACTION_UPDATE:
            default:
                String t = intent.getStringExtra(EXTRA_TITLE);
                String a = intent.getStringExtra(EXTRA_ARTIST);
                String art = intent.getStringExtra(EXTRA_ART_URL);
                boolean playing = intent.getBooleanExtra(EXTRA_IS_PLAYING, currentIsPlaying);
                long posMs = intent.getLongExtra(EXTRA_POSITION_MS, currentPositionMs);
                long durMs = intent.getLongExtra(EXTRA_DURATION_MS, currentDurationMs);

                if (t != null && !t.isEmpty()) currentTitle = t;
                if (a != null && !a.isEmpty()) currentArtist = a;
                currentIsPlaying = playing;
                currentPositionMs = Math.max(0L, posMs);
                currentDurationMs = Math.max(0L, durMs);

                String safeArt = art == null ? "" : art.trim();
                if (!safeArt.equals(currentArtUrl)) {
                    currentArtUrl = safeArt;
                    currentBitmap = null;
                    if (!safeArt.isEmpty()) {
                        fetchArtworkAsync(safeArt);
                    }
                }

                requestFocusAndWakeLock(currentIsPlaying);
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
        requestFocusAndWakeLock(false);
        try {
            if (audioManager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
                audioManager.abandonAudioFocusRequest(audioFocusRequest);
            }
        } catch (Exception ignored) {}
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
        requestFocusAndWakeLock(false);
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
