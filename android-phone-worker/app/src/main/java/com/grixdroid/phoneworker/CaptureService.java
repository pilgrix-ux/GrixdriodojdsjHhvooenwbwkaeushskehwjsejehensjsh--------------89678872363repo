package com.grixdroid.phoneworker;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Handler;
import android.os.IBinder;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;

public final class CaptureService extends Service {
    static final String EXTRA_RESULT_CODE = "result_code";
    static final String EXTRA_RESULT_DATA = "result_data";
    private static final String CHANNEL = "grixdroid_capture";
    private static final String ACTION_STOP = "com.grixdroid.phoneworker.STOP_CAPTURE";

    private MediaProjection projection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private int framesReceived;

    @Override public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(
            CHANNEL, "GRIXDroid screen sharing", NotificationManager.IMPORTANCE_LOW));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        if (intent == null || !intent.hasExtra(EXTRA_RESULT_DATA)) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        startForeground(1, buildNotification("Waiting for screen capture"), 
            android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);

        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        Intent resultData = intent.getParcelableExtra(EXTRA_RESULT_DATA);
        projection = manager.getMediaProjection(
            intent.getIntExtra(EXTRA_RESULT_CODE, -1), resultData);

        if (projection == null) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        Handler handler = new Handler(getMainLooper());
        projection.registerCallback(new MediaProjection.Callback() {
            @Override public void onStop() {
                stopSelf();
            }
        }, handler);

        DisplayMetrics metrics = new DisplayMetrics();
        WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        Display display = windowManager.getDefaultDisplay();
        display.getRealMetrics(metrics);

        imageReader = ImageReader.newInstance(
            metrics.widthPixels, metrics.heightPixels, PixelFormat.RGBA_8888, 2);
        imageReader.setOnImageAvailableListener(reader -> {
            Image image = null;
            try {
                image = reader.acquireLatestImage();
                if (image != null) {
                    framesReceived++;
                    if (framesReceived == 1 || framesReceived % 30 == 0) {
                        NotificationManager notifications = getSystemService(NotificationManager.class);
                        notifications.notify(1, buildNotification(
                            "Capturing locally · " + framesReceived + " frames received"));
                    }
                }
            } catch (IllegalStateException ignored) {
                // The reader may be closed while Android is revoking the projection.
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
            stopSelf(startId);
        } else {
            NotificationManager notifications = getSystemService(NotificationManager.class);
            notifications.notify(1, buildNotification("Screen capture is active"));
        }
        return START_NOT_STICKY;
    }

    private Notification buildNotification(String message) {
        Intent stopIntent = new Intent(this, CaptureService.class).setAction(ACTION_STOP);
        PendingIntent stopPendingIntent = PendingIntent.getService(
            this, 17, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        return new Notification.Builder(this, CHANNEL)
            .setContentTitle("GRIXDroid screen sharing")
            .setContentText(message)
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setOngoing(true)
            .addAction(new Notification.Action.Builder(
                android.R.drawable.ic_media_pause, "Stop sharing", stopPendingIntent).build())
            .build();
    }

    @Override public void onDestroy() {
        if (virtualDisplay != null) {
            virtualDisplay.release();
            virtualDisplay = null;
        }
        if (imageReader != null) {
            imageReader.setOnImageAvailableListener(null, null);
            imageReader.close();
            imageReader = null;
        }
        if (projection != null) {
            projection.stop();
            projection = null;
        }
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
