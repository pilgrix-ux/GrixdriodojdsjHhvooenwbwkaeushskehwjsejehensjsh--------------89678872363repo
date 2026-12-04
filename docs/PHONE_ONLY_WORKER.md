# GRIXDroid phone-only worker

This document used to describe the screen-capture-only prototype. The current implementation has since been extended to pair an Android phone with its owner's GRIXDroid account and send a view-only screen preview to the workspace.

For the current setup, pairing steps, preview behavior, security model, and known limitations, use [PERSONAL_PHONE_WORKER.md](PERSONAL_PHONE_WORKER.md).

## Current implementation

- Native Android app for Android 8.0+ with a foreground MediaProjection capture service.
- Explicit Android system consent is required each time screen sharing starts.
- One-time eight-digit pairing code, valid for five minutes.
- Phone upload credential and pairing code are stored as hashes in the private Supabase schema.
- Screen frames are JPEG-compressed and sent over HTTPS to the Railway provider service.
- The signed-in owner views the latest frame through a short-lived device-scoped viewer token and the website's same-origin API route.
- Unpairing revokes the phone's stored credential and ends its cloud session.
- A visible Android notification and in-app Stop button end screen capture.

## Limits to keep clear

- This release is a screen preview, not remote control. It does not send taps, swipes, key presses, or commands to the phone.
- The website refreshes JPEG frames at about two frames per second. This is not WebRTC video.
- The latest frame is held in the Railway process memory and is not durable storage.
- Screen sharing is never silent or unattended: the phone owner must approve the Android screen-capture prompt and can stop sharing at any time.
- A real handset test is required before describing a particular phone model or Android build as verified.

## Build

GitHub Actions builds a debug APK from `android-phone-worker/` and uploads it as `grixdroid-phone-worker-debug`. Install the APK on the phone, then follow the steps in [PERSONAL_PHONE_WORKER.md](PERSONAL_PHONE_WORKER.md).
