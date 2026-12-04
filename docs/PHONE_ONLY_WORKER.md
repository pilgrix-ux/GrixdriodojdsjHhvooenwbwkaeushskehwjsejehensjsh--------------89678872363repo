# GRIXDroid phone-only worker (prototype)

This is a native Android app project intended to run directly on an owner's Android phone. It does not require a PC, Chromebook, USB ADB host, root access, or a custom ROM.

## Current prototype scope

- Launches on Android 8.0+ and targets Android 14-compatible foreground screen capture.
- Requests notification permission on Android 13+ so the owner can see the active-session notification and Stop control.
- Requests screen sharing through Android's system MediaProjection consent dialog.
- Starts a foreground service with a persistent notification and a visible **Stop sharing** action.
- Shows in-app status after the permission prompt, including errors and a live frame counter.
- Creates a local virtual display and reads screen frames into an in-memory image reader while the owner-approved session is active.

## Important: not yet a remote worker

This milestone validates the on-device screen-capture path only. It does **not** save or transmit frames to Railway, register a device, receive remote touch commands, launch apps remotely, or integrate with the existing USB physical-worker queue. Do not describe it as a remotely controllable device until those features are implemented and tested.

## Build

GitHub Actions builds a debug APK from `android-phone-worker/` and uploads it as the `grixdroid-phone-worker-debug` artifact. Download the artifact from the successful workflow run, extract the APK, and install it on the TECNO. Android may ask you to allow installation from the browser or file manager used to open the APK.

## Owner privacy

- Screen capture requires explicit approval in Android's system dialog each time a capture session is started.
- On Android 13+, the app requests notification permission before opening the screen-sharing dialog. It will not start capture when notification permission is denied.
- A persistent notification indicates active capture and includes a Stop sharing action.
- The owner can also revoke screen capture using Android's system privacy controls.
- Captured frames are read locally and immediately closed; this prototype does not store or transmit them.
- This prototype has no cloud connection and exposes no ADB or network control port.
- Do not add unattended capture, remote input, or multi-user access without an explicit owner consent flow, authenticated session authorization, visible session state, and a reliable stop/revoke mechanism.

## Device expectations

The TECNO Spark 30C's 4 GB physical RAM is sufficient to test this lightweight app shell, but it is not a guarantee of smooth real-time video encoding. The extra 4 GB RAM expansion is storage-backed and is not equivalent to physical RAM. Keep the phone plugged in and test on Wi-Fi before considering continuous streaming.
