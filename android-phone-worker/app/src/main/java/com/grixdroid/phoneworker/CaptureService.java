package com.grixdroid.phoneworker;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.IBinder;

public final class CaptureService extends Service {
    static final String EXTRA_RESULT_CODE = "result_code";
    static final String EXTRA_RESULT_DATA = "result_data";
    private static final String CHANNEL = "grixdroid_capture";
    private MediaProjection projection;

    @Override public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "GRIXDroid screen sharing", NotificationManager.IMPORTANCE_LOW));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        Notification notification = new Notification.Builder(this, CHANNEL)
            .setContentTitle("GRIXDroid screen sharing")
            .setContentText("Screen capture is active. Stop it from the notification.")
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .build();
        startForeground(1, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        if (intent == null || !intent.hasExtra(EXTRA_RESULT_DATA)) { stopSelf(); return START_NOT_STICKY; }
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        projection = manager.getMediaProjection(intent.getIntExtra(EXTRA_RESULT_CODE, ActivityResult.RESULT_CANCELED),
            (Intent) intent.getParcelableExtra(EXTRA_RESULT_DATA));
        if (projection == null) stopSelf();
        else projection.registerCallback(new MediaProjection.Callback() {
            @Override public void onStop() { stopSelf(); }
        }, new android.os.Handler(getMainLooper()));
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        if (projection != null) projection.stop();
        super.onDestroy();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    private static final class ActivityResult { static final int RESULT_CANCELED = 0; }
}
