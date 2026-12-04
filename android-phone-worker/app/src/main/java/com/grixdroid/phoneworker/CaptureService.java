package com.grixdroid.phoneworker;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;

public final class CaptureService extends Service {
    static final String EXTRA_RESULT_CODE = "result_code";
    static final String EXTRA_RESULT_DATA = "result_data";
    static final String ACTION_STATUS = "com.grixdroid.phoneworker.CAPTURE_STATUS";
    static final String EXTRA_STATUS = "status";
    static final String ACTION_STOP = "com.grixdroid.phoneworker.STOP_CAPTURE";

    private static final String CHANNEL = "grixdroid_capture";
    private static final int NOTIFICATION_ID = 1;

    private MediaProjection projection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private int framesReceived;
    private boolean captureStarted;
    private boolean startupFailed;

    private final MediaProjection.Callback projectionCallback = new MediaProjection.Callback() {
        @Override public void onStop() {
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
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            sendStatus("Screen sharing stopped.");
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        if (captureStarted) {
            sendStatus("Capture running. Frames received: " + framesReceived);
            return START_NOT_STICKY;
        }

        try {
            if (intent == null || !intent.hasExtra(EXTRA_RESULT_DATA)) {
                throw new IllegalArgumentException("Android did not return the screen-sharing permission data.");
            }

            Notification initialNotification = buildNotification("Starting screen capture…");
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(
                    NOTIFICATION_ID,
                    initialNotification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                );
            } else {
                startForeground(NOTIFICATION_ID, initialNotification);
            }

            MediaProjectionManager manager =
                getSystemService(MediaProjectionManager.class);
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
            if (projection == null) {
                throw new IllegalStateException("Android did not create a screen-capture session.");
            }

            Handler handler = new Handler(getMainLooper());
            projection.registerCallback(projectionCallback, handler);

            DisplayMetrics metrics = new DisplayMetrics();
            WindowManager windowManager =
                (WindowManager) getSystemService(WINDOW_SERVICE);
            Display display = windowManager.getDefaultDisplay();
            display.getRealMetrics(metrics);
            if (metrics.widthPixels <= 0 || metrics.heightPixels <= 0) {
                throw new IllegalStateException("Android returned an invalid screen size.");
            }

            imageReader = ImageReader.newInstance(
                metrics.widthPixels,
                metrics.heightPixels,
                PixelFormat.RGBA_8888,
                2
            );
            imageReader.setOnImageAvailableListener(reader -> {
                Image image = null;
                try {
                    image = reader.acquireLatestImage();
                    if (image != null) {
                        framesReceived++;
                        if (framesReceived == 1 || framesReceived % 30 == 0) {
                            String message = "Capturing locally · " + framesReceived + " frames received";
                            updateNotification(message);
                            sendStatus(message);
                        }
                    }
                } catch (IllegalStateException ignored) {
                    // Android may close the reader while revoking screen capture.
                } finally {
                    if (image != null) image.close();
                }
            }, handler);

            virtualDisplay = projection.createVirtualDisplay(
                "GRIXDroid-Phone-Capture",
                metrics.widthPixels,
                metrics.heightPixels,
                metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                handler
            );

            if (virtualDisplay == null) {
                throw new IllegalStateException("Android could not create the screen virtual display.");
            }

            captureStarted = true;
            updateNotification("Screen capture is active. Waiting for first frame…");
            sendStatus("Capture running. Waiting for the first screen frame…");
        } catch (RuntimeException error) {
            startupFailed = true;
            String detail = error.getMessage();
            if (detail == null || detail.trim().isEmpty()) {
                detail = error.getClass().getSimpleName();
            }
            sendStatus("ERROR: " + detail);
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    private Notification buildNotification(String message) {
        Intent stopIntent = new Intent(this, CaptureService.class)
            .setAction(ACTION_STOP);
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
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }
}
