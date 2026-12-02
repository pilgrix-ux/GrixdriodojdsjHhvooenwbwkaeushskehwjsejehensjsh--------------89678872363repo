# GRIXDroid cloud-device foundation

## What this milestone adds

This milestone introduces the first account-scoped control-plane layer:

- Supabase Auth is used for customer identity.
- Each provisioning request is owned by the authenticated user.
- Device inventory and session metadata are readable only by the device owner.
- Device lifecycle writes are reserved for trusted server-side services.
- Worker records, runtime handles and persistent-volume references live in a private database schema.
- The website has a Cloud Devices workspace for sign-in, device inventory and provisioning requests.
- The Android viewer sends taps, swipes, Back/Home/Recent and text input through a user-owned command queue; service-role-only RPCs keep worker credentials out of the browser.

A queued request is only a durable request record. It is **not** an Android device and does not mean an emulator has booted.

## Runtime layout

The intended system has four separate parts:

1. **Web client** — account sign-in, device inventory, provisioning requests and an interactive WebRTC viewer.
2. **Control plane** — authenticates users, validates quotas, claims provisioning requests, schedules workers and issues short-lived sessions.
3. **Android worker** — runs one or more isolated Android Emulator/Cuttlefish instances and reports health to the control plane.
4. **Persistent volume** — one private writable data volume per device, mounted back to the same device after stop/start or worker recovery.

The existing Rust/WebAssembly ARM Lab remains a separate research feature. The existing ADB bridge remains a private bridge to an already-attached phone or emulator. Neither is a cloud Android worker.

## Persistent storage contract

Every provisioned device must have a stable device ID and a separate persistent-volume reference. The Android data directory must survive a session disconnect, browser logout and normal worker restart. Runtime process memory and ephemeral container files are not a persistence layer.

The public cloud_devices table contains storage state and reported size only. Actual volume paths, runtime handles, worker addresses and streaming credentials belong in the private schema or a trusted worker service. Never return those fields to browser clients.

The first host implementation should use a persistent filesystem volume mounted into the worker container. Object storage can hold snapshots and backups, but it should not be presented as a low-latency block device unless a proper block-volume layer is implemented.

## Account isolation

The migration uses auth.uid() ownership policies:

- A user can list and submit only their own provisioning requests.
- A user can cancel only their own queued requests.
- A user can read only devices and session metadata tied to their own account.
- Browser users cannot change device state, assign workers or alter runtime references.
- Users can enqueue only allowlisted input for their own running device with a ready stream; worker claim/finish RPCs are executable only by `service_role`.
- Service-role credentials must stay in trusted server-side services and must never be included in Vite variables or browser bundles.

The UI keeps access tokens in page memory and refreshes them through Supabase Auth. The website uses only a Supabase publishable key, which is designed for public clients; database RLS is the authorization boundary.

## First host strategy

The current repository does not have a persistent Android worker host. The GitHub Actions Play Store emulator is temporary CI, and the ADB bridge controls an existing attached phone/emulator. Do not use either as a public customer session host.

A future worker should:

1. Enroll with a per-worker credential issued by the control plane.
2. Send heartbeats and capability information.
3. Claim one queued request using a short lease to avoid duplicate provisioning.
4. Create an isolated Android runtime and a separate persistent data volume.
5. Boot Android and report verified properties and storage attachment.
6. Expose a short-lived session through an authenticated streaming gateway.
7. On stop, checkpoint state, detach the volume and release worker capacity without deleting customer data.

The worker defaults to Google's official Android 15 (API 35) `google_apis_playstore` Emulator system image and Pixel 7 AVD definition. The Android Emulator worker may advertise Pixel AVD definitions only. Samsung Galaxy S22/S23/S24/S24 Ultra, OPPO Find X8 Pro and Xiaomi 14 Ultra are exact-device targets, not emulator skins: they require the matching physical handset, OEM firmware and Android build. The emulator worker is now explicitly blocked from advertising or provisioning those targets. The control plane will expose OEM model/version pairs only from a future `android-physical` provider that reports an exact `device_targets` entry with a verified manufacturer, model, Android release and non-empty build fingerprint. This prevents a generic Android image from being relabeled as One UI, ColorOS or HyperOS. ADB metadata verification must run on the attached device, not on a profile file. iPhone 11–15 require a separate macOS host running Apple's iOS Simulator and are not selectable on the Android worker. This is a genuine Android system image with the Android framework/userspace and, for the Play Store target, Google Play services; it is not the browser-based Dalvik HLE experiment. The worker checks Android build properties, Settings and the packages expected for the selected image before marking a device ready. Use of Google Play-enabled images for a public hosted service needs a separate review of Google's applicable terms; GRIXDroid does not copy or redistribute Google proprietary packages.

## Configuration

Copy .env.example to .env.local and set:

- VITE_SUPABASE_URL
- VITE_SUPABASE_PUBLISHABLE_KEY

Only the publishable key belongs in the frontend. Never set VITE_SUPABASE_SERVICE_ROLE_KEY.

Apply the ordered migrations under `supabase/migrations/` to the dedicated GRIXDroid Supabase project. The latest migrations add selected Android release/model metadata, a worker-capability lookup RPC, queue/RLS validation, capacity-aware target discovery and the expanded Samsung/OPPO/Xiaomi profile allowlist. Do not reuse a different application's project without intentionally reviewing ownership, billing and existing data.

**Data API exposure:** Supabase changed the default exposure behavior for newly created tables in 2026. If the project does not expose the public schema through its Data API, explicitly enable the public schema in the project's API settings before using this browser REST integration. The migration grants only the required table privileges and still enforces RLS.


## Android worker agent

The repository now includes `server/cloud-worker.mjs`. It is a host-side Android Emulator supervisor, not a container that magically supplies an Android VM on any hosting provider.

The worker:

- Registers a heartbeat and capability record in the private worker registry.
- Claims one queued request at a time using an atomic database function and a renewable 10-minute lease.
- Creates a distinct AVD home directory for each request under `GRIXDROID_DATA_ROOT/devices/<request-id>/avd-home`.
- Boots the selected official Android Emulator system image, waits for `sys.boot_completed`, verifies Android framework/build properties and expected Google Play packages, then records the device and private runtime/volume reference.
- Leaves the AVD data directory in place when stopped and can start the same AVD again.
- Exposes a loopback-only development API for health, device inventory, screenshots, tap/swipe, navigation keys, text entry, start and stop.

The worker API is not the public customer session gateway. Keep it on loopback or a private network. Public users must not receive the service-role key, worker API token, worker IP address, AVD paths or direct ADB access. Browser screen controls use the owner-scoped `cloud_device_actions` table; the worker polls its private command queue through service-role RPCs, and recovers commands left processing after a worker crash.

### Database setup

The dedicated Supabase project is **Grix emulator**. Keep the following migration files in sync with its migration history:

1. `supabase/migrations/20261119175734_grixdroid_cloud_devices.sql`
2. `supabase/migrations/20261119175837_grixdroid_worker_queue.sql`
3. `supabase/migrations/20261119175841_grixdroid_webrtc_streams.sql`
4. `supabase/migrations/20261119192634_grixdroid_device_controls.sql`
5. `supabase/migrations/20261119194619_grixdroid_apk_install_tools.sql`
6. `supabase/migrations/20261119194706_grixdroid_apk_owner_read_policy.sql`
7. `supabase/migrations/20261122002011_grixdroid_selectable_android_targets.sql`
8. `supabase/migrations/20261122002238_grixdroid_capacity_aware_device_options.sql`
9. `supabase/migrations/20261122003120_grixdroid_expanded_android_profiles.sql`
10. `supabase/migrations/20261122004215_grixdroid_verified_oem_physical_targets.sql`
11. `supabase/migrations/20261122004433_grixdroid_physical_worker_queue.sql`
12. `supabase/migrations/20261128184819_grixdroid_display_resolution_actions.sql`
13. `supabase/migrations/20261201174826_grixdroid_android_store_actions.sql`
14. `supabase/migrations/20261201201356_grixdroid_android_17_support.sql`
15. `supabase/migrations/20261201201420_grixdroid_android_17_support.sql` (idempotent migration-ledger sync)

The worker-queue migration adds service-role-only RPCs for heartbeat, atomic provisioning claims, lease renewal, completion/failure and device-state changes. The device-controls migration adds an owner-scoped command queue. The APK-install migration adds a private `grixdroid-apks` bucket (50 MB per APK), per-account folder policies, APK-install commands and a worker claim RPC that returns the owning user ID. The owner-read policy allows a signed-in user to inspect only their own APK objects. Worker RPCs remain service-role-only and are not callable by `anon` or `authenticated`. The owner-queued `resolution` action accepts only `native`, `180p`, `360p`, `480p`, `720p`, `1080p` and `2k`; the worker maps these presets to fixed Android display sizes and rejects arbitrary dimensions.

Do not apply these migrations to the unrelated Pilgrix Android or GRIX CODE projects. The dedicated GRIXDroid database is already configured. A persistent Android worker and an HTTPS WebRTC gateway still have to be enrolled for public live sessions.

### Worker host setup

The worker host needs Node.js 20+, Android SDK Command-line Tools, Android Emulator, Android Platform Tools, and the system images you plan to offer. The worker does not download SDK components itself.

For the full Android 12, 12L, 13, 14, 15, 16 and 17 matrix, run this on the persistent worker host:

```bash
ANDROID_SDK_ROOT=/opt/android-sdk \
GRIXDROID_ANDROID_API_LEVELS=31,32,33,34,35,36,37 \
bash scripts/install-android-system-matrix.sh
```

The installer accepts the Android SDK licences, installs the Emulator tools and the Google APIs images shown by the current SDK catalog, verifies each installed image and checks that the Pixel 6–9 device definitions exist. For recent releases it automatically chooses the `google_apis_ps16k` variant when the standard image is not listed. It prints the exact `GRIXDROID_SYSTEM_IMAGES` and `GRIXDROID_DEVICE_MODELS` settings to copy into the private worker environment. To use Google Play Store images instead, set `GRIXDROID_ANDROID_IMAGE_TAG=google_apis_playstore` before running it; choose only API levels for which that package appears in the SDK Manager catalog.

Then configure the private worker:

```bash
cp .env.worker.example .env.worker
```

Set `SUPABASE_URL`, a server-only `SUPABASE_API_KEY` (`sb_secret_...`) and `SUPABASE_SERVICE_ROLE_JWT` (the legacy service_role JWT used for the worker RPC role claim), `GRIXDROID_WORKER_ID` (a stable UUID), `ANDROID_SDK_ROOT`, and `GRIXDROID_DATA_ROOT`. For a single target, install Android 15 / Pixel 7. For the full matrix, use the installer above and set its generated `GRIXDROID_SYSTEM_IMAGES` and `GRIXDROID_DEVICE_MODELS` values. The website will show only model/version combinations present in a fresh worker heartbeat. The worker sends the secret API key only through `apikey` and the JWT only through `Authorization: Bearer`. Keep `.env.worker` out of Git and never copy either value into a `VITE_` variable. A legacy-only `SUPABASE_SERVICE_ROLE_KEY` variable remains available as a temporary fallback.

Start it from the repository root:

```bash
npm ci
npm run device-worker
```

### No-KVM development mode

On a Linux host without KVM, the Android Emulator can run in software CPU emulation only with an explicit opt-in. Set:

```dotenv
GRIXDROID_ACCEL=off
GRIXDROID_ENABLE_SOFTWARE_EMULATION=1
GRIXDROID_GPU_MODE=software
GRIXDROID_MAX_DEVICES=1
```

This mode is very slow and is for development experiments, not a practical multi-user production host. Hardware-accelerated Android Emulator instances use the host's supported virtualization facility (KVM on Linux, Hypervisor.Framework on macOS, or WHPX on Windows). See the [Android Emulator command-line options](https://developer.android.com/studio/run/emulator-commandline) and [acceleration guide](https://developer.android.com/studio/run/emulator-acceleration).

The default worker image is `system-images;android-35;google_apis_playstore;x86_64`. With the default `GRIXDROID_SYSTEM_IMAGE`, only Android 15 is advertised. When `GRIXDROID_SYSTEM_IMAGES` is set, the worker checks every configured package at startup and advertises only those Android releases. It also validates the configured device models against the local Android SDK device catalog. The worker refuses to label a boot successful unless Android's system properties and Settings package are present; for a Play Store target it also verifies `com.android.vending` and `com.google.android.gms`. Existing AVDs are checked against their configured image; changing image targets requires a new device rather than silently reusing an incompatible data disk. GRIXDroid does not bundle or redistribute Google Play or Play services.

### Worker API

The local API uses a bearer token:

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/v1/health` | Minimal worker health |
| GET | `/api/v1/devices` | List devices assigned to this worker |
| POST | `/api/v1/devices/:id/start` | Start an existing device without wiping its data |
| POST | `/api/v1/devices/:id/stop` | Stop a device while retaining its AVD directory |
| GET | `/api/v1/devices/:id/screenshot` | Capture the Android display as PNG |
| POST | `/api/v1/devices/:id/actions` | Allowlisted tap, swipe, navigation key or text action |

This API is intended for host-local development and diagnostics. It is not routed through the website's customer authentication. The optional MediaMTX WHIP/WHEP publishing path is separate; see [WebRTC streaming setup](WEBRTC_STREAMING.md). Do not expose the worker API directly to the internet. Remote binding requires explicit opt-in, a long API token, a strict origin list and a trusted HTTPS/private-network gateway.

### Persistence and operational limits

The worker stores the AVD home directory and its writable Android data image below `GRIXDROID_DATA_ROOT`. That root must be backed by durable disk (or a persistent host volume if containerized). Do not put it in `/tmp`, a GitHub Actions workspace, or an ephemeral deployment filesystem. The worker does not pass `-wipe-data` when starting a customer AVD. Back up the data root before changing Android Emulator or system-image versions. The Android CI smoke test writes a value to Android's Settings database, stops and restarts the same AVD without wiping it, and checks that the value and Play Store packages remain present.

The worker is currently a single-host development provider. The WHIP/WHEP integration is optional and requires a separately operated MediaMTX gateway, FFmpeg WHIP support, and a version-matched scrcpy server. It does not yet provide NAT/egress isolation, per-user bandwidth quotas, snapshot/restore across different hosts, APK upload endpoint or multi-host rescheduler. A cloud device can be booted only when this process runs on a host with the required Android SDK image and durable storage.

## Honest current boundary

This is the control-plane/data-model foundation, not an Appetize.io replacement yet:

- No persistent Android worker is currently enrolled in the connected backend. The selector is therefore expected to show no choices until an operator starts a configured worker.
- No device image is being launched for a customer.
- No MediaMTX gateway or worker host is deployed; the repository contains an optional WHIP/WHEP streaming integration that still needs host configuration.
- No public network egress/IP isolation is provisioned yet.
- No Google Play packages are redistributed by GRIXDroid.

The database migrations include provider-specific target discovery: the Android Emulator worker exposes Pixel AVD targets, while Samsung/OPPO/Xiaomi models are claimable only from a verified physical-device capability record. The physical worker code is present, but no OEM handset worker is enrolled yet. The connected backend currently has zero registered workers and zero provisioned devices. The model picker therefore keeps the hardware catalogue visible with Not connected labels and disables device creation until a matching worker reports a ready Android/version combination. The next deployment milestone is to install the Pixel worker on a durable virtualization host, connect dedicated physical handsets to individual physical workers, configure MediaMTX and the Vercel frontend variable, then run end-to-end boot, touch, cleanup, reconnect and WHEP playback tests. This repository change does not create or purchase hosting.


## Security review status

The Supabase security advisor flags two authenticated-callable SECURITY DEFINER functions: `grixdroid_get_device_options()` and `grixdroid_target_supported(text,text)`. They are intentionally used to read a narrow availability result from the private worker registry without granting browser roles access to `grixdroid_private`. Both functions set an empty search path, require an authenticated `auth.uid()`, and return only device options or a boolean. Their execute grants must remain limited to `authenticated`; do not grant browser roles access to the private schema or worker tables. Re-review these functions if their return shape or caller permissions change.

The private worker tables intentionally have no browser RLS policies because the schema is revoked from `public`, `anon` and `authenticated`; only the server-side `service_role` is granted schema/table access. Keep this separation intact.

The connected project's Auth leaked-password protection setting is still disabled according to the Supabase security advisor. It is a project Auth configuration setting, not a SQL/RLS setting; enable it in Supabase Dashboard → Authentication → Settings → Passwords before inviting testers. The connected tool integration does not expose that Auth configuration control, so this repository change cannot toggle it.
