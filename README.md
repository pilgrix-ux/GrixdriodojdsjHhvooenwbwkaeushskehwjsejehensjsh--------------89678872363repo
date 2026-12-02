# GRIXDroid

**A cross-platform virtual-phone workspace in development, with a GRIX-native runtime as the primary path and staged Android app compatibility.**

The first browser-native GRIX virtual phone is now implemented in the web workspace. It creates independent phone profiles with a GRIX home screen, Notes, Calculator, Clock, Files, Settings, a bundled app catalogue, optional Tasks and Web apps, and local per-phone data. These GRIX apps run directly in the browser without starting Android, a KVM-backed VM or an Android worker. This is an early built-in-app runtime, not yet a third-party .gapp marketplace or general Android APK emulator. The Android client and staged APK compatibility layer remain future implementation work. The repository also includes a private ADB bridge, an experimental Rust/WebAssembly ARM/Dalvik lab and worker-backed Android test-device foundations.

## Current capabilities

- ARMv7-era CPU core with ARM and Thumb execution
- CP15 and a subset of short-descriptor memory management
- Emulated memory and peripheral paths, including UART, timers, interrupts, and framebuffer/VRAM
- Browser canvas rendering, touch and keyboard input
- CPU state, register, and instruction debugging
- ROM and custom hexadecimal program loading
- Experimental Linux kernel boot plumbing
- APK and DEX parsing with a small Dalvik HLE interpreter for limited workloads

## Important limitations

GRIXDroid is **not a complete Android operating system** and is not a general-purpose APK emulator. It does not provide full Android userspace, ART, zygote, Binder compatibility, SurfaceFlinger, multidex support, or general JNI/native-library execution. Most ordinary Play Store APKs will not run in the browser-native experimental HLE runtime. A separate temporary CI workflow now boots the official Google Play-enabled Android Emulator image and checks that Play Store and Google Play services are present; that CI device is not yet connected to the public website.

The APK runner supports only a narrow subset of DEX instructions and framework calls. Treat this as a systems research prototype, not a replacement for the Android Emulator or a real Android device.

## Cloud device manager foundation

The Cloud Devices workspace and self-hosted Android worker agent now provide the first account-scoped control-plane and host-side runtime foundation:

- Supabase Auth sign-up/sign-in for an individual account.
- Per-account provisioning request history.
- Owner-scoped cloud device and session inventory.
- A database migration with Row Level Security and private worker/runtime metadata.
- Persistent-volume metadata kept separate from browser-visible device records.
- A worker agent that claims queued requests, boots individual Android Emulator AVDs, preserves their writable data directories, and exposes a loopback-only diagnostic API.

The worker code and optional WHIP/WHEP streaming integration are in the repository. The connected GRIXDroid database has the account-scoped schema, including Android version/model selection, but **no persistent Android worker is currently registered**. Until an operator installs the Android SDK images, starts a worker on a durable host and configures streaming, provisioning requests cannot become live Android devices. This is not yet a managed public cloud phone service. See [Cloud device architecture](docs/CLOUD_DEVICE_ARCHITECTURE.md) before configuring a worker.

To configure the workspace, copy `.env.example` to `.env.local`, set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`, and apply the ordered migrations in `supabase/migrations/` to the dedicated GRIXDroid Supabase project. Both `VITE_` values are public and are compiled into the browser bundle: use only the project URL and the `sb_publishable_...` key. Keep every `sb_secret_...` key and legacy `service_role` JWT in server-only worker environment variables. Enable and review Row Level Security for all exposed tables. The worker sends the `sb_secret_...` key in the `apikey` header and the legacy `service_role` JWT separately in the `Authorization` header. Supabase projects may require enabling the `public` schema in Data API settings before the website can query these tables.

## Google sign-in

The workspace supports Google sign-in through Supabase Auth using the PKCE authorization-code flow. Configure the Google OAuth web client in Supabase and add the app origin to Supabase Auth's redirect allow-list before using the button. Keep the Google client secret only in the Supabase provider settings. See [Google Auth setup](docs/GOOGLE_AUTH_SETUP.md).

## Self-hosted Android worker

The cloud worker boots a genuine Android Emulator system image—not the browser-native ARM/Dalvik research runtime—for each queued device request. By default it uses Android 15 (API 35) with Google Play Store, Google Play services and a Pixel 7 virtual device. Device Sandbox can offer Android 12, 12L, 13, 14, 15, 16 and 17 plus Pixel 6–9 / Pro AVD definitions, but only when the selected system image and model are enabled on a recently connected Android Emulator worker. Samsung Galaxy S22/S23/S24/S24 Ultra, OPPO Find X8 Pro and Xiaomi 14 Ultra are real-device targets: they must run on the matching physical handset and its OEM firmware/build. The generic Android Emulator worker is deliberately blocked from advertising or provisioning those models. A dedicated physical-device agent now verifies the reported manufacturer, product model, hardware model, Android release and full build fingerprint before advertising an OEM handset. It is one real USB-connected device per worker; see [physical device worker setup](docs/PHYSICAL_DEVICE_WORKER.md). iPhone 11–15 require a separate macOS iOS Simulator worker and are not available on Android workers. It needs a persistent host with Android SDK Command-line Tools, Emulator, Platform Tools, the selected system images and durable storage. On boot it verifies Android system properties and the expected packages before reporting the device as ready.

```bash
cp .env.worker.example .env.worker
# Edit .env.worker with the dedicated GRIXDroid Supabase URL, a server-only sb_secret API key,
# a legacy service_role JWT for the worker role claim, stable worker UUID, Android SDK path
# and persistent data directory.
npm ci
npm run device-worker
```

Install the default Android 15 image with `sdkmanager --licenses` and `sdkmanager "platform-tools" "emulator" "system-images;android-35;google_apis_playstore;x86_64"` before starting the worker. To install Android 12, 12L, 13, 14, 15, 16 and 17 plus Pixel 6–9 profiles, run `ANDROID_SDK_ROOT=/opt/android-sdk GRIXDROID_ANDROID_API_LEVELS=31,32,33,34,35,36,37 bash scripts/install-android-system-matrix.sh`. The installer checks the live SDK catalog and automatically selects the `google_apis_ps16k` image for a recent API level when required. Copy the printed `GRIXDROID_SYSTEM_IMAGES` and `GRIXDROID_DEVICE_MODELS` values into `.env.worker`. The worker advertises only installed choices, and the website never presents uninstalled versions/models as available. Google Play-enabled hosted sessions need a separate terms review; GRIXDroid does not redistribute Google packages. Apply all fifteen Supabase migration files in order before starting the worker. The Appetize-style live workspace provides a framed Android screen, Show/Hide device controls, developer details, touch/swipe, Home/Power, rotation, dark mode, font sizing, emulator fingerprint input and screenshot capture. APK uploads use the private `grixdroid-apks` bucket (50 MB maximum) and the worker installs the uploaded package with `adb install -r`; APK bytes never go in the database command row. For optional WebRTC, configure the matching scrcpy server JAR, an FFmpeg build with the WHIP muxer, the MediaMTX host and the signed-in viewer endpoint; see [WebRTC streaming setup](docs/WEBRTC_STREAMING.md). For a Linux host without KVM, software CPU emulation is an explicit development-only option and is very slow; see [the worker setup guide](docs/CLOUD_DEVICE_ARCHITECTURE.md). The worker API defaults to loopback and is not directly exposed to website visitors. Pixel and physical workers now create owner-scoped session rows with short renewable leases; the MediaMTX auth callback requires a current session lease as well as device ownership before allowing WebRTC playback.

## Genuine Samsung, OPPO and Xiaomi worker

Use a dedicated, account-free lab handset connected to the worker host by USB. Configure a separate `.env.physical-worker` with the exact device properties read from ADB, the matching MediaMTX publishing credentials and a unique worker UUID. The physical worker requires `GRIXDROID_PHYSICAL_ENABLE_RESET=1` as an explicit destructive-cleanup opt-in. It resets session-installed apps, baseline third-party app data and common shared folders between controlled test sessions; this is not a factory reset or a hardened multi-tenant Android sandbox. Do not enroll a personal phone or expose the worker to untrusted public users. See [physical device worker setup](docs/PHYSICAL_DEVICE_WORKER.md).

## InstaBox Android 14 provider

The provider service can create one generic Android 14 test phone on InstaBox (`docs/INSTABOX_ANDROID_PROVIDER.md`). It is a container in its own microVM, x86_64 only, with software rendering and no Google Play or Google services. The Free plan has one machine, runs of about two hours and a 30-minute idle pause, so it is not a 24/7 device. Samsung, OPPO and Xiaomi models still require the matching physical handsets. The provider creates nothing unless `GET /v1/usage` proves a zero-cost Free plan with an open slot, registers devices in the private provider registry only, and shows the single allowlisted owner's phones (private testing only; InstaBox's terms bar offering it to third parties) in a separate InstaBox section of the Android Devices page (`docs/INSTABOX_CUSTOMER_PROXY.md`). It does not use the worker queue, and no persistent Android worker is enrolled by it.

## Persistent Linux worker deployment

For a reboot-safe Pixel worker and an optional one-handset physical OEM worker, use the [persistent Linux host runbook](docs/PERSISTENT_WORKER_HOST.md). It includes systemd units, private environment-file placement, KVM requirements and service health checks. The runbook does not provision a VM or MediaMTX host.

## Real Android web integration

The website now includes a **Real Android device** panel. It connects to an Android phone or an already-running Android Emulator through the private ADB bridge in `server/adb-bridge.mjs`.

Start it on a computer with Node.js 20+, Android Platform Tools and an authorized Android device:

```bash
npm install
npm run device-bridge
```

Then use the website panel with `http://127.0.0.1:8787` from that same computer. The panel supports screen mirroring, taps/swipes, navigation keys, APK installation, installed-app launching and logcat. It detects Google Play Store on the attached Android system and offers an Open Google Play Store control when present. See [web device integration setup](docs/WEB_DEVICE_INTEGRATION.md).

This bridge controls an existing phone or emulator; it does not create a persistent cloud phone. The bridge is loopback-only by default. Remote access requires explicit token, HTTPS, origin and network configuration. Never put a shared production bridge token in the public frontend.

## No-cost Android emulator development

GRIXDroid includes an optional real-Android smoke test using a temporary GitHub-hosted macOS runner. macOS uses Apple's Hypervisor.framework, so this development workflow does not require renting a Linux KVM machine.

Run it from **Actions → Android Emulator Smoke (Free macOS) → Run workflow**. It boots an Android API 35 virtual device using Google's `google_apis_playstore` system image, verifies Android Settings, Play Store and Google Play services, launches the Store UI without a personal account, then stops and restarts the same AVD to verify a value in Android's Settings database survives. It saves a short-lived evidence artifact.

This is an automated CI test, **not** an always-on cloud phone or a public streaming service. Standard GitHub-hosted runners are free for public repositories; see [GitHub Actions billing](https://docs.github.com/en/actions/concepts/billing-and-usage). The distinction between the temporary test emulator, private ADB bridge and a future persistent device host is documented in [the free-first Android plan](docs/FREE_FIRST_ANDROID_PLAN.md).

## Free physical Samsung, OPPO and Xiaomi testing

Before using the metered Google Developer Device Platform path, use Firebase Android Device Streaming on a Firebase **Spark (no-cost) project**. Google currently includes **30 streaming minutes per project per month** on Spark. Android Studio's remote-device catalog includes partner labs operated by Samsung, OPPO, Xiaomi and other manufacturers; the exact handset and Android version depend on live availability in the catalog.

1. Use an authorised Google account and a Firebase project on the Spark plan. Spark does not require a payment method for its no-cost features; do not link a billing account or upgrade to Blaze for this test.
2. In Android Studio, open **View → Tool Windows → Device Manager → Select Remote Devices**.
3. Filter the catalog to Partner Device Labs, select an available Samsung, OPPO or Xiaomi phone, and connect.
4. Use the short session to check the genuine OEM firmware, screen layout and app behaviour.
5. Finish with **Return and Erase Device** so the lab phone is wiped and returned.

The 30-minute allowance is shared across the Firebase project and is not a permanent GRIXDroid worker. This is a manual developer test, not a customer-facing cloud session and not an ADB/WebRTC integration. The existing GRIXDroid USB ADB worker does not accept this remote transport. See [the free Firebase and OEM-device runbook](docs/GOOGLE_DEVICE_PLATFORM.md#free-first-manual-testing-through-firebase-spark) for the current limits and boundaries.

Firebase Test Lab also has a Spark quota of 5 physical-device test runs and 10 virtual-device test runs per day, but it runs APK tests rather than providing a continuous interactive phone. See [Test Lab quotas](https://firebase.google.com/docs/test-lab/usage-quotas-pricing).

## Genuine Samsung, OPPO and Xiaomi hardware

The device catalogue includes real OEM phones hosted by Google's Developer Device Platform. GRIXDroid now has an operator-run, billing-gated preflight to reserve a supported physical model, verify its live Android build identity over ADB, and release the reservation. This is a hardware access test only; it does not yet enrol DDP devices into customer sessions. See [the Google physical-device preflight runbook](docs/GOOGLE_DEVICE_PLATFORM.md) for the supported device list, costs, setup and remaining integration work.

## Android runtime provider strategy

The primary product path is the GRIX-native runtime: a shared Rust core compiled to WebAssembly for the web/PWA and linked into a native Android client. It will manage virtual phones, app packages, lifecycle, permissions, storage and simulated device services without booting Android or relying on KVM. Android APK support is a separate staged compatibility project; the official Android Emulator remains an optional worker-backed test provider for apps that need genuine Android behaviour. Cuttlefish remains an optional future AOSP engineering provider, not a requirement for GRIX-native phones. See the [GRIXDroid runtime roadmap](docs/GRIXDROID_RUNTIME_ROADMAP.md) and [Android runtime foundation](docs/ANDROID_RUNTIME_FOUNDATION.md) for the architecture and current implementation boundaries.

## Run locally

Requirements: Rust stable, the wasm32-unknown-unknown target, wasm-pack, and Node.js 20 or newer.

```bash
git clone https://github.com/pilgrix-ux/Grixdriod.git
cd Grixdriod
npm ci
npm run dev
```

Open the Vite URL printed in the terminal.

For a production build:

```bash
npm run build
npm run preview
```

Run Rust tests:

```bash
cargo test --locked --lib
```

The production build compiles the Rust crate to WebAssembly, then runs TypeScript checking and Vite.

## Project structure

- src/cpu.rs, src/memory.rs, src/cp15.rs: ARM CPU and memory model
- src/android/: APK/AXML/DEX parsing and constrained Dalvik HLE runtime
- src/lib.rs: WebAssembly exports
- src/main.ts, src/style.css: browser UI and rendering
- src/grix-virtual-phones.ts, src/grix-virtual-phones.css: first-party GRIX browser phone runtime and UI
- server/cloud-worker.mjs: persistent Android Emulator worker agent
- server/physical-device-worker.mjs: verified one-handset Samsung/OPPO/Xiaomi worker
- server/mediamtx-auth.mjs: owner and short-lived session lease checks for WebRTC playback
- docs/: implementation notes and current support boundaries

## Attribution

GRIXDroid is an adaptation of [NekoDroid](https://github.com/nishal21/NekoDroid), created by Nishal K. The upstream project is distributed under the MIT License. The MIT license and required copyright notice are retained in LICENSE.

GRIXDroid is an independent project and is not affiliated with or endorsed by Google. Android is a trademark of Google LLC.
