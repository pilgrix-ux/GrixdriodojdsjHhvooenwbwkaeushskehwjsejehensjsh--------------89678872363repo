# GRIXDroid personal Android phone worker

This worker pairs an Android handset with the signed-in owner's GRIXDroid workspace and publishes a view-only screen preview.

## Pair and start

1. Install the latest **GRIXDroid Phone Worker** APK on the Android phone.
2. Sign in at the GRIXDroid website and open **Android Devices**.
3. Select **Generate pairing code**. The 8-digit code is single-use and expires after five minutes.
4. Open the Android app, enter the code, and tap **Pair phone**.
5. Tap **Start screen sharing** and approve Android's system screen-capture prompt.
6. Keep the app's persistent screen-sharing notification visible. The phone's screen preview appears in the workspace once the first JPEG frame arrives.

The pairing code is exchanged over HTTPS. The backend stores only hashes of the code and the phone's upload credential. Screen frames are JPEG images sent over HTTPS to the GRIXDroid provider service; the website receives a short-lived, owner-scoped viewer token. The latest frame is held in the provider service's memory and is replaced by subsequent frames.

## Preview and controls

- The site refreshes the screen preview about twice per second. This is a lightweight JPEG preview, not a WebRTC video stream.
- The feature is view-only. It does not send taps, swipes, key presses, or other input to the phone.
- Android displays the system screen-sharing indicator/notification. Use the app's **Stop screen sharing** button or the notification's **Stop sharing** action to end capture.
- When the phone stops sending frames, its two-minute session lease expires and the site shows it as offline.
- **Unpair phone** revokes the phone upload credential. Pair it again to reconnect.

## Privacy and limitations

Screen sharing may expose anything visible on the phone, including app content and notifications. Start it only when you are comfortable sharing what is on screen. The upload is enabled only after pairing and granting Android's screen-capture permission. Do not share sensitive content while preview is active.

The preview service stores only the most recent frame per connected phone in process memory. Frames are not inserted into the Supabase database or a persistent object store. Restarting the provider service clears in-memory frames; the phone re-sends frames while the foreground capture service remains active.

The first release is designed for personal-device screen viewing. It does not provide remote input, APK installation on the personal phone, background capture without the Android consent flow, or a low-latency WebRTC stream.
