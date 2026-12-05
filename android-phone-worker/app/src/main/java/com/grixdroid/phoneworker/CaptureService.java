package com.grixdroid.phoneworker;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public final class CaptureService extends Service {
    static final String EXTRA_RESULT_CODE = "result_code";
    static final String EXTRA_RESULT_DATA = "result_data";
    static final String ACTION_STATUS = "com.grixdroid.phoneworker.CAPTURE_STATUS";
    static final String EXTRA_STATUS = "status";
    static final String ACTION_STOP = "com.grixdroid.phoneworker.STOP_CAPTURE";

    private static final String CHANNEL = "grixdroid_capture";
    private static final int NOTIFICATION_ID = 1;
    private static final String PHONE_API = "https://grixdriodojdsjhhvooenwbwkaeushskehwjsejehensjsh-production.up.railway.app";
    private static final String PREFS = "grixdroid_phone_worker";
    private static final int MAX_CAPTURE_EDGE = 1080;
    private static final int JPEG_QUALITY = 58;
    private static final long FRAME_INTERVAL_MS = 500L;

    private MediaProjection projection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread captureThread;
    private Handler captureHandler;
    private ExecutorService uploadExecutor;
    private ExecutorService commandExecutor;
    private final AtomicBoolean uploadInProgress = new AtomicBoolean(false);
    private final AtomicBoolean commandPollInProgress = new AtomicBoolean(false);
    private int framesReceived;
    private volatile int framesSent;
    private long lastUploadScheduledAt;
    private boolean captureStarted;
    private volatile boolean startupFailed;
    private volatile boolean uploadDisabled;

    private final MediaProjection.Callback projectionCallback = new MediaProjection.Callback() {
        @Override public void onStop() {
            startupFailed = true;
            sendStatus("Screen capture was stopped by Android.");
            stopSelf();
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(
            CHANNEL,
            "GRIXDroid screen sharing",
            NotificationManager.IMPORTANCE_LOW
        ));
        captureThread = new HandlerThread("grixdroid-screen-capture");
        captureThread.start();
        captureHandler = new Handler(captureThread.getLooper());
        uploadExecutor = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "grixdroid-frame-upload");
            thread.setDaemon(true);
            return thread;
        });
        commandExecutor = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "grixdroid-remote-commands");
            thread.setDaemon(true);
            return thread;
        });
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            sendStatus("Screen sharing stopped.");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (captureStarted) {
            sendStatus("Capture running. Frames sent to Grixdroid: " + framesSent);
            return START_NOT_STICKY;
        }

        try {
            String phoneToken = getSharedPreferences(PREFS, MODE_PRIVATE).getString("phone_token", "");
            if (phoneToken.length() < 30) {
                throw new IllegalStateException("Pair this phone with Grixdroid before sharing its screen.");
            }
            if (intent == null || !intent.hasExtra(EXTRA_RESULT_DATA)) {
                throw new IllegalArgumentException("Android did not return the screen-sharing permission data.");
            }

            Notification initialNotification = buildNotification("Starting secure screen sharing…");
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(
                    NOTIFICATION_ID,
                    initialNotification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                );
            } else {
                startForeground(NOTIFICATION_ID, initialNotification);
            }

            MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
            Intent resultData;
            if (Build.VERSION.SDK_INT >= 33) {
                resultData = intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent.class);
            } else {
                resultData = intent.getParcelableExtra(EXTRA_RESULT_DATA);
            }
            int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, -1);
            if (resultData == null || resultCode != Activity.RESULT_OK) {
                throw new IllegalArgumentException("The screen-sharing permission response was incomplete.");
            }

            projection = manager.getMediaProjection(resultCode, resultData);
            if (projection == null) throw new IllegalStateException("Android did not create a screen-capture session.");
            projection.registerCallback(projectionCallback, captureHandler);

            DisplayMetrics metrics = new DisplayMetrics();
            WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
            Display display = windowManager.getDefaultDisplay();
            display.getRealMetrics(metrics);
            if (metrics.widthPixels <= 0 || metrics.heightPixels <= 0) {
                throw new IllegalStateException("Android returned an invalid screen size.");
            }

            float scale = Math.min(1f, (float) MAX_CAPTURE_EDGE / Math.max(metrics.widthPixels, metrics.heightPixels));
            int captureWidth = Math.max(1, Math.round(metrics.widthPixels * scale));
            int captureHeight = Math.max(1, Math.round(metrics.heightPixels * scale));

            imageReader = ImageReader.newInstance(
                captureWidth,
                captureHeight,
                PixelFormat.RGBA_8888,
                2
            );
            imageReader.setOnImageAvailableListener(this::onImageAvailable, captureHandler);

            virtualDisplay = projection.createVirtualDisplay(
                "GRIXDroid-Phone-Capture",
                captureWidth,
                captureHeight,
                metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                captureHandler
            );
            if (virtualDisplay == null) {
                throw new IllegalStateException("Android could not create the screen virtual display.");
            }

            captureStarted = true;
            updateNotification("Sharing your screen with Grixdroid. Tap Stop sharing to end.");
            sendStatus(RemoteControlAccessibilityService.isEnabled()
                ? "Capture running. Screen sharing and remote touch control are ready."
                : "Capture running. Enable GRIXDroid Remote Control in Accessibility settings to allow taps and swipes.");
            captureHandler.postDelayed(commandPollRunnable, 250);
        } catch (RuntimeException error) {
            startupFailed = true;
            String detail = error.getMessage();
            if (detail == null || detail.trim().isEmpty()) detail = error.getClass().getSimpleName();
            sendStatus("ERROR: " + detail);
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    private final Runnable commandPollRunnable = new Runnable() {
        @Override public void run() {
            if (!captureStarted || startupFailed) return;
            if (RemoteControlAccessibilityService.isEnabled() &&
                commandPollInProgress.compareAndSet(false, true) &&
                commandExecutor != null && !commandExecutor.isShutdown()) {
                String token = getSharedPreferences(PREFS, MODE_PRIVATE).getString("phone_token", "");
                commandExecutor.execute(() -> pollRemoteCommands(token));
            }
            captureHandler.postDelayed(this, 350L);
        }
    };

    private void pollRemoteCommands(String token) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(PHONE_API + "/v1/phone/commands").openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(1800);
            connection.setReadTimeout(1800);
            connection.setUseCaches(false);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            int status = connection.getResponseCode();
            if (status == HttpURLConnection.HTTP_OK) {
                String responseText = readError(connection.getInputStream());
                JSONObject response = new JSONObject(responseText);
                JSONArray commands = response.optJSONArray("commands");
                if (commands != null) {
                    for (int index = 0; index < commands.length(); index++) {
                        JSONObject command = commands.optJSONObject(index);
                        if (command != null) RemoteControlAccessibilityService.dispatchRemoteCommand(command);
                    }
                }
            } else if (status == HttpURLConnection.HTTP_UNAUTHORIZED || status == HttpURLConnection.HTTP_FORBIDDEN) {
                sendStatus("Remote control connection expired. Pair this phone again to reconnect.");
            }
        } catch (Exception ignored) {
            // Network interruptions are transient; the next short poll retries automatically.
        } finally {
            if (connection != null) connection.disconnect();
            commandPollInProgress.set(false);
        }
    }

    private void onImageAvailable(ImageReader reader) {
        Image image = null;
        try {
            image = reader.acquireLatestImage();
            if (image == null) return;
            framesReceived++;
            if (uploadDisabled) return;
            long now = System.currentTimeMillis();
            if (now - lastUploadScheduledAt < FRAME_INTERVAL_MS || !uploadInProgress.compareAndSet(false, true)) return;
            lastUploadScheduledAt = now;

            Bitmap bitmap = imageToBitmap(image);
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, output)) {
                bitmap.recycle();
                uploadInProgress.set(false);
                return;
            }
            bitmap.recycle();
            byte[] jpeg = output.toByteArray();
            output.close();

            String token = getSharedPreferences(PREFS, MODE_PRIVATE).getString("phone_token", "");
            uploadExecutor.execute(() -> uploadFrame(jpeg, token));
        } catch (Exception error) {
            uploadInProgress.set(false);
            if (framesReceived == 1) {
                String detail = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
                sendStatus("ERROR: Could not prepare a screen frame: " + detail);
            }
        } finally {
            if (image != null) image.close();
        }
    }

    private Bitmap imageToBitmap(Image image) {
        int width = image.getWidth();
        int height = image.getHeight();
        Image.Plane[] planes = image.getPlanes();
        if (planes == null || planes.length == 0) throw new IllegalStateException("Android returned an empty screen frame.");
        Image.Plane plane = planes[0];
        ByteBuffer buffer = plane.getBuffer().duplicate();
        int rowStride = plane.getRowStride();
        int pixelStride = plane.getPixelStride();
        if (pixelStride < 4 || rowStride < width * pixelStride) {
            throw new IllegalStateException("Android returned an unsupported screen pixel layout.");
        }
        int[] pixels = new int[width * height];
        for (int y = 0; y < height; y++) {
            int row = y * rowStride;
            for (int x = 0; x < width; x++) {
                int index = row + x * pixelStride;
                int red = buffer.get(index) & 0xff;
                int green = buffer.get(index + 1) & 0xff;
                int blue = buffer.get(index + 2) & 0xff;
                int alpha = buffer.get(index + 3) & 0xff;
                pixels[y * width + x] = Color.argb(alpha, red, green, blue);
            }
        }
        return Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888);
    }

    private void uploadFrame(byte[] jpeg, String token) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(PHONE_API + "/v1/phone/frames").openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(7_000);
            connection.setReadTimeout(7_000);
            connection.setDoOutput(true);
            connection.setUseCaches(false);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Content-Type", "image/jpeg");
            connection.setFixedLengthStreamingMode(jpeg.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(jpeg);
            }
            int status = connection.getResponseCode();
            if (status == HttpURLConnection.HTTP_NO_CONTENT || status == 429) {
                if (status == HttpURLConnection.HTTP_NO_CONTENT) {
                    framesSent++;
                    if (framesSent == 1 || framesSent % 4 == 0) {
                        String message = "Screen is visible on Grixdroid · " + framesSent + " frames sent";
                        updateNotification(message);
                        sendStatus(message);
                    }
                }
            } else if (status == HttpURLConnection.HTTP_UNAUTHORIZED || status == HttpURLConnection.HTTP_FORBIDDEN) {
                uploadDisabled = true;
                startupFailed = true;
                sendStatus("ERROR: This phone's pairing is no longer valid. Generate a new pairing code on Grixdroid and pair again.");
                stopSelf();
            } else {
                String detail = readError(connection.getErrorStream());
                if (status >= 500) {
                    updateNotification("Grixdroid connection is temporarily unavailable. Retrying…");
                    sendStatus("Uploading screen to Grixdroid…");
                } else {
                    startupFailed = true;
                    sendStatus("ERROR: Screen upload failed (" + status + "). " + detail);
                    stopSelf();
                }
            }
        } catch (Exception error) {
            updateNotification("Reconnecting to Grixdroid screen preview…");
            if (framesSent == 0) sendStatus("Uploading screen to Grixdroid… Network reconnect will be attempted automatically.");
        } finally {
            if (connection != null) connection.disconnect();
            uploadInProgress.set(false);
        }
    }

    private String readError(InputStream stream) {
        if (stream == null) return "";
        try (InputStream input = stream; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[2048];
            int count;
            int total = 0;
            while ((count = input.read(buffer)) > 0 && total < 16 * 1024) {
                int allowed = Math.min(count, 16 * 1024 - total);
                output.write(buffer, 0, allowed);
                total += allowed;
            }
            return output.toString(java.nio.charset.StandardCharsets.UTF_8.name())
                .replaceAll("[\\r\\n]+", " ").trim();
        } catch (Exception ignored) {
            return "";
        }
    }

    private Notification buildNotification(String message) {
        Intent stopIntent = new Intent(this, CaptureService.class).setAction(ACTION_STOP);
        PendingIntent stopPendingIntent = PendingIntent.getService(
            this,
            17,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new Notification.Builder(this, CHANNEL)
            .setContentTitle("GRIXDroid screen sharing")
            .setContentText(message)
            .setOngoing(true)
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .addAction(new Notification.Action.Builder(
                android.R.drawable.ic_media_pause,
                "Stop sharing",
                stopPendingIntent
            ).build())
            .build();
    }

    private void updateNotification(String message) {
        NotificationManager notifications = getSystemService(NotificationManager.class);
        notifications.notify(NOTIFICATION_ID, buildNotification(message));
    }

    private void sendStatus(String message) {
        Intent update = new Intent(ACTION_STATUS);
        update.setPackage(getPackageName());
        update.putExtra(EXTRA_STATUS, message);
        sendBroadcast(update);
    }

    @Override public void onDestroy() {
        captureStarted = false;
        if (!startupFailed) sendStatus("Screen sharing stopped.");
        if (imageReader != null) {
            imageReader.setOnImageAvailableListener(null, null);
        }
        if (projection != null) {
            try {
                projection.unregisterCallback(projectionCallback);
            } catch (RuntimeException ignored) {
                // Projection may already have been revoked by Android.
            }
        }
        if (virtualDisplay != null) {
            virtualDisplay.release();
            virtualDisplay = null;
        }
        if (imageReader != null) {
            imageReader.close();
            imageReader = null;
        }
        if (projection != null) {
            projection.stop();
            projection = null;
        }
        if (captureHandler != null) captureHandler.removeCallbacks(commandPollRunnable);
        if (uploadExecutor != null) uploadExecutor.shutdownNow();
        if (commandExecutor != null) commandExecutor.shutdownNow();
        if (captureThread != null) captureThread.quitSafely();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }
}
