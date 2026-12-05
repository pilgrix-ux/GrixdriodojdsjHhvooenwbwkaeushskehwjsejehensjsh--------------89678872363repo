package com.grixdroid.phoneworker;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.os.Handler;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;

import org.json.JSONObject;

public final class RemoteControlAccessibilityService extends AccessibilityService {
    private static volatile RemoteControlAccessibilityService instance;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // The service intentionally does not inspect app content or window text.
    }

    @Override
    public void onInterrupt() {
        // No ongoing accessibility feedback is active.
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    public static boolean isEnabled() {
        return instance != null;
    }

    public static boolean dispatchRemoteCommand(JSONObject command) {
        RemoteControlAccessibilityService service = instance;
        if (service == null || command == null) return false;
        service.mainHandler.post(() -> service.performRemoteCommand(command));
        return true;
    }

    private void performRemoteCommand(JSONObject command) {
        String type = command.optString("type", "");
        if ("key".equals(type)) {
            String key = command.optString("key", "");
            if ("BACK".equals(key)) performGlobalAction(GLOBAL_ACTION_BACK);
            else if ("HOME".equals(key)) performGlobalAction(GLOBAL_ACTION_HOME);
            else if ("RECENTS".equals(key)) performGlobalAction(GLOBAL_ACTION_RECENTS);
            return;
        }

        WindowManager windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        Display display = windowManager.getDefaultDisplay();
        DisplayMetrics metrics = new DisplayMetrics();
        display.getRealMetrics(metrics);
        if (metrics.widthPixels <= 0 || metrics.heightPixels <= 0) return;

        Path path = new Path();
        long duration;
        if ("tap".equals(type)) {
            float x = clamp(command.optDouble("x", -1));
            float y = clamp(command.optDouble("y", -1));
            if (x < 0 || y < 0) return;
            path.moveTo(x * metrics.widthPixels, y * metrics.heightPixels);
            duration = 80;
        } else if ("swipe".equals(type)) {
            float x1 = clamp(command.optDouble("x1", -1));
            float y1 = clamp(command.optDouble("y1", -1));
            float x2 = clamp(command.optDouble("x2", -1));
            float y2 = clamp(command.optDouble("y2", -1));
            if (x1 < 0 || y1 < 0 || x2 < 0 || y2 < 0) return;
            path.moveTo(x1 * metrics.widthPixels, y1 * metrics.heightPixels);
            path.lineTo(x2 * metrics.widthPixels, y2 * metrics.heightPixels);
            duration = Math.max(100, Math.min(1200, command.optLong("durationMs", 300)));
        } else {
            return;
        }

        GestureDescription gesture = new GestureDescription.Builder()
            .addStroke(new GestureDescription.StrokeDescription(path, 0, duration))
            .build();
        dispatchGesture(gesture, null, mainHandler);
    }

    private float clamp(double value) {
        if (!Double.isFinite(value) || value < 0 || value > 1) return -1;
        return (float) value;
    }
}
