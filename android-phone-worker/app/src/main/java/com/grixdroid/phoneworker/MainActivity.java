package com.grixdroid.phoneworker;

import android.Manifest;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public final class MainActivity extends Activity {
    private static final int CAPTURE_REQUEST = 4101;
    private static final int NOTIFICATIONS_REQUEST = 4102;

    private MediaProjectionManager projectionManager;
    private TextView statusView;
    private Button startButton;
    private Button stopButton;
    private boolean receiverRegistered;

    private final BroadcastReceiver statusReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            String message = intent.getStringExtra(CaptureService.EXTRA_STATUS);
            if (message != null) showStatus(message);
        }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        projectionManager = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);

        ScrollView scroll = new ScrollView(this);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(24);
        layout.setPadding(pad, dp(36), pad, pad);
        scroll.addView(layout);

        TextView title = new TextView(this);
        title.setText("GRIXDroid Phone Worker");
        title.setTextSize(24);
        layout.addView(title);

        TextView explanation = new TextView(this);
        explanation.setText("This prototype captures your screen locally after you approve Android's system prompt. It does not upload screen frames or accept remote-control commands yet. A persistent notification and the Stop button below let you end capture.");
        explanation.setTextSize(16);
        LinearLayout.LayoutParams explanationParams =
            new LinearLayout.LayoutParams(-1, -2);
        explanationParams.topMargin = dp(12);
        layout.addView(explanation, explanationParams);

        statusView = new TextView(this);
        statusView.setTextSize(16);
        statusView.setText("Status: Not sharing");
        LinearLayout.LayoutParams statusParams =
            new LinearLayout.LayoutParams(-1, -2);
        statusParams.topMargin = dp(28);
        statusParams.bottomMargin = dp(16);
        layout.addView(statusView, statusParams);

        startButton = new Button(this);
        startButton.setText("Approve screen sharing");
        startButton.setOnClickListener(v -> beginCapture());
        layout.addView(startButton);

        stopButton = new Button(this);
        stopButton.setText("Stop sharing");
        stopButton.setEnabled(false);
        stopButton.setOnClickListener(v -> {
            stopButton.setEnabled(false);
            showStatus("Stopping screen capture…");
            stopService(new Intent(this, CaptureService.class));
        });
        layout.addView(stopButton);

        setContentView(scroll);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    @Override protected void onStart() {
        super.onStart();
        IntentFilter filter = new IntentFilter(CaptureService.ACTION_STATUS);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(statusReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(statusReceiver, filter);
        }
        receiverRegistered = true;
    }

    @Override protected void onStop() {
        if (receiverRegistered) {
            unregisterReceiver(statusReceiver);
            receiverRegistered = false;
        }
        super.onStop();
    }

    private void beginCapture() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            showStatus("Notification permission is required so the active sharing notification and Stop control stay visible.");
            requestPermissions(
                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                NOTIFICATIONS_REQUEST
            );
            return;
        }
        requestScreenCapture();
    }

    private void requestScreenCapture() {
        showStatus("Waiting for you to approve Android screen sharing…");
        startButton.setEnabled(false);
        try {
            startActivityForResult(
                projectionManager.createScreenCaptureIntent(),
                CAPTURE_REQUEST
            );
        } catch (RuntimeException error) {
            startButton.setEnabled(true);
            showStatus("Could not open Android screen-sharing permission: " + error.getMessage());
        }
    }

    @Override public void onRequestPermissionsResult(
        int requestCode, String[] permissions, int[] grantResults
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == NOTIFICATIONS_REQUEST) {
            if (grantResults.length > 0 &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                requestScreenCapture();
            } else {
                startButton.setEnabled(true);
                showStatus("Notification permission was denied. Allow notifications for GRIXDroid Phone Worker, then try again.");
            }
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != CAPTURE_REQUEST) return;

        if (resultCode != RESULT_OK || data == null) {
            startButton.setEnabled(true);
            showStatus("Screen sharing was cancelled. Nothing is being captured.");
            return;
        }

        showStatus("Permission approved. Starting the screen-capture service…");
        Intent service = new Intent(this, CaptureService.class);
        service.putExtra(CaptureService.EXTRA_RESULT_CODE, resultCode);
        service.putExtra(CaptureService.EXTRA_RESULT_DATA, data);
        try {
            startForegroundService(service);
            stopButton.setEnabled(true);
        } catch (RuntimeException error) {
            startButton.setEnabled(true);
            stopButton.setEnabled(false);
            showStatus("Android could not start the capture service: " + error.getMessage());
        }
    }

    private void showStatus(String message) {
        if (statusView != null) statusView.setText("Status: " + message);
        boolean running = message.startsWith("Capture running") ||
            message.startsWith("Capturing locally");
        boolean finished = message.startsWith("ERROR") ||
            message.startsWith("Screen sharing stopped") ||
            message.startsWith("Screen sharing was cancelled") ||
            message.startsWith("Screen capture was stopped");
        if (startButton != null) {
            if (running) startButton.setEnabled(false);
            else if (finished) startButton.setEnabled(true);
        }
        if (stopButton != null && (finished || running)) {
            stopButton.setEnabled(running);
        }
    }
}
