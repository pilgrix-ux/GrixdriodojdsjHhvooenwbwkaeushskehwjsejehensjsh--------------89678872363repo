package com.grixdroid.phoneworker;

import android.Manifest;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.ComponentName;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputFilter;
import android.text.InputType;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public final class MainActivity extends Activity {
    private static final int CAPTURE_REQUEST = 4101;
    private static final int NOTIFICATIONS_REQUEST = 4102;
    private static final String PHONE_API = "https://grixdriodojdsjhhvooenwbwkaeushskehwjsejehensjsh-production.up.railway.app";
    private static final String PREFS = "grixdroid_phone_worker";

    private MediaProjectionManager projectionManager;
    private EditText pairingCodeInput;
    private TextView pairedView;
    private TextView statusView;
    private Button pairButton;
    private Button startButton;
    private Button stopButton;
    private Button remoteControlButton;
    private TextView remoteControlStatus;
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
        int pad = dp(22);
        layout.setPadding(pad, dp(30), pad, pad);
        scroll.addView(layout);

        TextView title = new TextView(this);
        title.setText("GRIXDroid Phone Worker");
        title.setTextSize(24);
        title.setTextColor(0xff162238);
        layout.addView(title);

        TextView explanation = new TextView(this);
        explanation.setText("Pair this phone with your Grixdroid workspace. When you start screen sharing, the phone sends a small screen preview over HTTPS so you can see it on the website. Android keeps its screen-sharing notification visible, and you can stop sharing at any time.");
        explanation.setTextSize(15);
        explanation.setTextColor(0xff566276);
        LinearLayout.LayoutParams explanationParams = new LinearLayout.LayoutParams(-1, -2);
        explanationParams.topMargin = dp(12);
        layout.addView(explanation, explanationParams);

        TextView pairingTitle = new TextView(this);
        pairingTitle.setText("1. Pair with your Grixdroid account");
        pairingTitle.setTextSize(18);
        pairingTitle.setTextColor(0xff202b40);
        LinearLayout.LayoutParams headingParams = new LinearLayout.LayoutParams(-1, -2);
        headingParams.topMargin = dp(28);
        layout.addView(pairingTitle, headingParams);

        TextView pairingHelp = new TextView(this);
        pairingHelp.setText("On the Grixdroid website, open Android Devices and generate a pairing code. Enter the 8-digit code below. It can only be used once and expires after 5 minutes.");
        pairingHelp.setTextSize(14);
        pairingHelp.setTextColor(0xff68758a);
        LinearLayout.LayoutParams helpParams = new LinearLayout.LayoutParams(-1, -2);
        helpParams.topMargin = dp(8);
        layout.addView(pairingHelp, helpParams);

        pairingCodeInput = new EditText(this);
        pairingCodeInput.setSingleLine(true);
        pairingCodeInput.setHint("8-digit pairing code");
        pairingCodeInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        pairingCodeInput.setFilters(new InputFilter[]{new InputFilter.LengthFilter(8)});
        pairingCodeInput.setTextSize(20);
        pairingCodeInput.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams codeParams = new LinearLayout.LayoutParams(-1, -2);
        codeParams.topMargin = dp(12);
        layout.addView(pairingCodeInput, codeParams);

        pairButton = new Button(this);
        pairButton.setText("Pair phone");
        pairButton.setOnClickListener(v -> pairPhone());
        layout.addView(pairButton, fullWidthParams());

        pairedView = new TextView(this);
        pairedView.setTextSize(13);
        pairedView.setTextColor(0xff35724c);
        LinearLayout.LayoutParams pairedParams = new LinearLayout.LayoutParams(-1, -2);
        pairedParams.topMargin = dp(8);
        layout.addView(pairedView, pairedParams);
        updatePairedState();

        TextView captureTitle = new TextView(this);
        captureTitle.setText("2. Share this phone screen");
        captureTitle.setTextSize(18);
        captureTitle.setTextColor(0xff202b40);
        LinearLayout.LayoutParams captureHeadingParams = new LinearLayout.LayoutParams(-1, -2);
        captureHeadingParams.topMargin = dp(30);
        layout.addView(captureTitle, captureHeadingParams);

        TextView captureHelp = new TextView(this);
        captureHelp.setText("After pairing, tap Start screen sharing and approve Android's system screen-capture prompt. Your real screen will appear on the Grixdroid website.");
        captureHelp.setTextSize(14);
        captureHelp.setTextColor(0xff68758a);
        LinearLayout.LayoutParams captureHelpParams = new LinearLayout.LayoutParams(-1, -2);
        captureHelpParams.topMargin = dp(8);
        layout.addView(captureHelp, captureHelpParams);

        TextView controlTitle = new TextView(this);
        controlTitle.setText("3. Allow remote touch control");
        controlTitle.setTextSize(18);
        controlTitle.setTextColor(0xff202b40);
        LinearLayout.LayoutParams controlHeadingParams = new LinearLayout.LayoutParams(-1, -2);
        controlHeadingParams.topMargin = dp(26);
        layout.addView(controlTitle, controlHeadingParams);

        TextView controlHelp = new TextView(this);
        controlHelp.setText("To tap and swipe from the Grixdroid website, enable the GRIXDroid Remote Control accessibility service below. Android requires you to switch it on yourself. The service only performs the actions you send from your own paired viewer; it does not read screen text.");
        controlHelp.setTextSize(14);
        controlHelp.setTextColor(0xff68758a);
        LinearLayout.LayoutParams controlHelpParams = new LinearLayout.LayoutParams(-1, -2);
        controlHelpParams.topMargin = dp(8);
        layout.addView(controlHelp, controlHelpParams);

        remoteControlStatus = new TextView(this);
        remoteControlStatus.setTextSize(13);
        remoteControlStatus.setTextColor(0xff68758a);
        LinearLayout.LayoutParams controlStatusParams = new LinearLayout.LayoutParams(-1, -2);
        controlStatusParams.topMargin = dp(8);
        layout.addView(remoteControlStatus, controlStatusParams);

        remoteControlButton = new Button(this);
        remoteControlButton.setText("Open Accessibility settings");
        remoteControlButton.setOnClickListener(v -> {
            try {
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            } catch (RuntimeException error) {
                showStatus("Could not open Accessibility settings: " + error.getMessage());
            }
        });
        layout.addView(remoteControlButton, fullWidthParams());
        updateRemoteControlState();

        statusView = new TextView(this);
        statusView.setTextSize(15);
        statusView.setTextColor(0xff303d52);
        statusView.setText("Status: Pair this phone to continue.");
        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(-1, -2);
        statusParams.topMargin = dp(22);
        statusParams.bottomMargin = dp(12);
        layout.addView(statusView, statusParams);

        startButton = new Button(this);
        startButton.setText("Start screen sharing");
        startButton.setEnabled(hasPhoneToken());
        startButton.setOnClickListener(v -> beginCapture());
        layout.addView(startButton, fullWidthParams());

        stopButton = new Button(this);
        stopButton.setText("Stop screen sharing");
        stopButton.setEnabled(false);
        stopButton.setOnClickListener(v -> {
            stopButton.setEnabled(false);
            showStatus("Stopping screen sharing…");
            stopService(new Intent(this, CaptureService.class));
        });
        layout.addView(stopButton, fullWidthParams());

        TextView safetyNote = new TextView(this);
        safetyNote.setText("Privacy: Android shows a system warning because screen sharing can expose anything visible on this phone, including notifications and apps. Only start sharing when you are ready. Use Stop screen sharing or the persistent notification to end it.");
        safetyNote.setTextSize(12);
        safetyNote.setTextColor(0xff7c8798);
        LinearLayout.LayoutParams noteParams = new LinearLayout.LayoutParams(-1, -2);
        noteParams.topMargin = dp(18);
        layout.addView(safetyNote, noteParams);

        setContentView(scroll);
    }

    private LinearLayout.LayoutParams fullWidthParams() {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        params.topMargin = dp(8);
        return params;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private boolean hasPhoneToken() {
        return getSharedPreferences(PREFS, MODE_PRIVATE).getString("phone_token", "").length() > 20;
    }

    private void updatePairedState() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String token = prefs.getString("phone_token", "");
        String name = prefs.getString("device_name", "");
        boolean paired = token.length() > 20;
        if (pairedView != null) {
            pairedView.setText(paired ? "Paired to Grixdroid as " + (name.isEmpty() ? "Android phone" : name) + "." : "This phone is not paired yet.");
        }
        if (startButton != null) startButton.setEnabled(paired);
    }

    private void pairPhone() {
        String code = pairingCodeInput.getText().toString().trim();
        if (!code.matches("\\d{8}")) {
            showStatus("Enter the 8-digit code displayed in your Grixdroid workspace.");
            return;
        }
        pairButton.setEnabled(false);
        startButton.setEnabled(false);
        showStatus("Securely pairing this phone…");

        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                URL url = new URL(PHONE_API + "/v1/phone/exchange");
                connection = (HttpURLConnection) url.openConnection();
                connection.setRequestMethod("POST");
                connection.setConnectTimeout(12_000);
                connection.setReadTimeout(15_000);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                JSONObject body = new JSONObject();
                body.put("pairingCode", code);
                body.put("manufacturer", Build.MANUFACTURER == null ? "Android" : Build.MANUFACTURER);
                body.put("model", Build.MODEL == null ? "Android phone" : Build.MODEL);
                body.put("androidRelease", Build.VERSION.RELEASE == null ? "" : Build.VERSION.RELEASE);
                byte[] requestBytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(requestBytes.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(requestBytes);
                }
                int status = connection.getResponseCode();
                InputStream stream = status >= 200 && status < 300 ? connection.getInputStream() : connection.getErrorStream();
                String responseText = readAll(stream);
                JSONObject response = new JSONObject(responseText);
                if (status < 200 || status >= 300) {
                    throw new IllegalStateException(response.optString("error", "Pairing failed. Generate a new code and try again."));
                }
                String token = response.optString("token", "");
                String deviceId = response.optString("deviceId", "");
                String deviceName = response.optString("deviceName", "Android phone");
                if (token.length() < 30 || deviceId.isEmpty()) {
                    throw new IllegalStateException("The pairing service returned an incomplete phone credential.");
                }
                getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                    .putString("phone_token", token)
                    .putString("device_id", deviceId)
                    .putString("device_name", deviceName)
                    .putString("token_expires_at", response.optString("expiresAt", ""))
                    .apply();
                runOnUiThread(() -> {
                    pairingCodeInput.setText("");
                    updatePairedState();
                    showStatus("Phone paired successfully. You can now start screen sharing.");
                });
            } catch (Exception error) {
                String detail = error.getMessage();
                if (detail == null || detail.trim().isEmpty()) detail = error.getClass().getSimpleName();
                final String message = detail;
                runOnUiThread(() -> {
                    updatePairedState();
                    showStatus("Pairing failed: " + message);
                });
            } finally {
                if (connection != null) connection.disconnect();
                runOnUiThread(() -> pairButton.setEnabled(true));
            }
        }, "grixdroid-phone-pair").start();
    }

    private String readAll(InputStream stream) throws Exception {
        if (stream == null) return "{}";
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            StringBuilder value = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) value.append(line);
            return value.toString();
        }
    }

    @Override protected void onResume() {
        super.onResume();
        updateRemoteControlState();
    }

    private void updateRemoteControlState() {
        if (remoteControlStatus == null) return;
        String enabled = Settings.Secure.getString(getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        String component = new ComponentName(this, RemoteControlAccessibilityService.class).flattenToString();
        boolean active = enabled != null && enabled.toLowerCase().contains(component.toLowerCase());
        remoteControlStatus.setText(active
            ? "Remote touch control is enabled. Start screen sharing to use it from the website."
            : "Remote touch control is off. Screen viewing still works; taps and swipes will stay disabled until you enable it.");
        remoteControlStatus.setTextColor(active ? 0xff35724c : 0xff68758a);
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
        updatePairedState();
    }

    @Override protected void onStop() {
        if (receiverRegistered) {
            unregisterReceiver(statusReceiver);
            receiverRegistered = false;
        }
        super.onStop();
    }

    private void beginCapture() {
        if (!hasPhoneToken()) {
            showStatus("Pair this phone with Grixdroid before starting screen sharing.");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            showStatus("Notification permission is required so the active screen-sharing notification and Stop control stay visible.");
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
            startButton.setEnabled(hasPhoneToken());
            showStatus("Screen sharing was cancelled. Nothing is being captured.");
            return;
        }

        showStatus("Permission approved. Connecting your phone screen to Grixdroid…");
        Intent service = new Intent(this, CaptureService.class);
        service.putExtra(CaptureService.EXTRA_RESULT_CODE, resultCode);
        service.putExtra(CaptureService.EXTRA_RESULT_DATA, data);
        try {
            startForegroundService(service);
            stopButton.setEnabled(true);
        } catch (RuntimeException error) {
            startButton.setEnabled(hasPhoneToken());
            stopButton.setEnabled(false);
            showStatus("Android could not start the capture service: " + error.getMessage());
        }
    }

    private void showStatus(String message) {
        if (statusView != null) statusView.setText("Status: " + message);
        boolean running = message.startsWith("Capture running") ||
            message.startsWith("Screen is visible on Grixdroid") ||
            message.startsWith("Uploading screen");
        boolean finished = message.startsWith("ERROR") ||
            message.startsWith("Pairing failed") ||
            message.startsWith("Screen sharing stopped") ||
            message.startsWith("Screen sharing was cancelled") ||
            message.startsWith("Screen capture was stopped");
        if (startButton != null) {
            if (running) startButton.setEnabled(false);
            else if (finished) startButton.setEnabled(hasPhoneToken());
        }
        if (stopButton != null && (finished || running)) stopButton.setEnabled(running);
    }
}
