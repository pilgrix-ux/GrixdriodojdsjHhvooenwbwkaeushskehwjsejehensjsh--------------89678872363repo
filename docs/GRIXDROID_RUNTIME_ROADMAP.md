# GRIXDroid native runtime roadmap

## Product decision

Build GRIXDroid as a cross-platform virtual-phone environment. The primary phone is a GRIX-native runtime, not a booted Android virtual machine. The same runtime core serves:

- **Web:** responsive workspace and installable PWA, with the runtime compiled to WebAssembly.
- **Android:** a native Android client that links the shared Rust runtime core and presents the same phone/app experience.

Android APK compatibility is a separate capability ladder. It should improve over time without making the core virtual-phone experience dependent on KVM, a hypervisor or a full Android system image.

## Runtime architecture

### 1. Shared runtime core (Rust)

Own the platform-neutral pieces in the existing Rust crate:

- virtual-device lifecycle and device profiles
- package validation, installation, updates and removal
- app lifecycle and task/window management
- permission and capability checks
- per-device and per-app storage boundaries
- input events, display metrics, orientation and back/home handling
- notification, clipboard, network and file-provider interfaces
- versioned host APIs so older apps keep predictable behaviour

The core must not depend on browser DOM APIs, Android framework classes or a host-specific filesystem. Expose a narrow host interface so the web and Android shells supply platform services.

### 2. Web and PWA host

Compile the shared core to WebAssembly. The web host provides:

- a virtual phone display with touch, pointer, keyboard and rotation input
- app windows and navigation controls
- private persistent storage using IndexedDB
- a package library and app-install flow
- a permission broker for clipboard, downloads, network and notifications
- safe app rendering in isolated frames with a capability-checked message bridge

The PWA is the first cross-platform client because it works on desktop and mobile browsers without a special device worker. It is not an Android emulator.

### 3. Native Android host

Build a native Android client around the same Rust core. The Android shell supplies display, touch, keyboard, lifecycle, notifications, file selection, network and secure local storage through a small JNI boundary. Android-specific code stays in the host adapter; app lifecycle and package semantics remain in the shared core.

Keep the web and Android clients on the same package format and runtime API version. Device data should be portable through an explicit export/import format rather than depending on one platform's private storage layout.

### 4. GRIX app package

Start with a signed, versioned .gapp package. Its manifest should include:

- stable app ID, display name, version and minimum runtime version
- entry point, icon and bundled assets
- requested permissions and capability declarations
- optional orientation and display requirements
- package signature and content hashes

The package manager validates the manifest, verifies the signature, checks runtime compatibility and installs into a per-device/per-app data namespace. Apps must not receive unrestricted access to host files, browser storage, secrets or worker APIs.

For the first release, app code should run in an isolated JavaScript/web environment. Route privileged operations through the host permission broker; do not expose arbitrary host functions directly to app code. A marketplace can later distribute signed packages and updates.

## Phone services to implement

Build stable APIs for:

| Service | First implementation |
|---|---|
| Display | Virtual resolution, density, status/navigation bars and rotation |
| Input | Touch, multi-touch, keyboard, back and home |
| Storage | Private app data, shared user files and export/import |
| Networking | Permission-gated HTTP(S) through host networking |
| Notifications | In-workspace notification center; map to OS notifications on Android |
| Permissions | Per-app grants, denials and revocation |
| Device info | Virtual model/profile, runtime version and display properties |
| Media | File picker, image/audio/video viewing through host adapters |

A phone profile is configuration and state owned by the GRIX runtime. It must not imply that the virtual phone is a certified Google/Android device or reproduce OEM firmware.

## Android compatibility ladder

Do not label the custom runtime as a general APK emulator. Existing APKs expect ART, Android framework classes, resources, lifecycle, services and sometimes JNI/native libraries. Add compatibility only for measured, tested slices:

1. **Package inspection:** improve APK/DEX/resource parsing and report why an app is or is not supported.
2. **DEX execution:** expand instruction coverage and verifier behaviour in the experimental interpreter.
3. **Framework API shim:** implement selected Android APIs behind explicit compatibility tests.
4. **App lifecycle and services:** activities, intents, resources, storage, permissions, notifications and process/task behaviour for supported app profiles.
5. **Native code:** investigate ABI/JNI support only after the managed-code path is dependable.
6. **Compatibility suites:** publish an app-by-app support matrix and regression suite. Unknown instructions or APIs should fail clearly instead of silently behaving as if supported.

For apps that require APIs not yet implemented, offer an optional genuine Android compatibility provider (Emulator or a verified physical device). That provider is a compatibility lane, not a prerequisite for GRIX-native apps.

## Security boundaries

- Treat all downloaded app packages as untrusted.
- Verify signatures and content hashes before installation.
- Run web-hosted app code in an isolated origin/frame and use a strict message protocol.
- Enforce permissions and quotas in the runtime host, not in app-controlled code.
- Give every virtual phone and every app separate storage namespaces.
- Never expose Supabase service-role credentials, ADB endpoints, worker APIs or host filesystem paths to app code.
- Require explicit user action before deleting devices, app data or persistent storage.

## Delivery sequence

### Phase 1 — Runtime contract
Define the package manifest, runtime API version, host service interfaces, lifecycle and permission model. Add Rust tests for deterministic install/start/stop and storage isolation.

### Phase 2 — Web virtual phone
Create, rename, start, stop and delete GRIX virtual phones in the web/PWA. Render a real home screen and ship a small set of first-party apps to validate the runtime. Persist phones and app data per signed-in account.

### Phase 3 — App ecosystem
Add .gapp import/export, package signing and verification, an app catalogue, update flow, app permissions and per-phone app management.

### Phase 4 — Android client
Ship the Android host with the same runtime core and package format. Verify that the same .gapp package behaves consistently on web and Android.

### Phase 5 — Android compatibility
Expand DEX and framework compatibility against an explicit test matrix. Retain a separate Android Emulator/physical-device path for apps outside the implemented compatibility surface.

## Current implementation status

The repository now includes the first browser-native GRIX phone runtime in `src/grix-virtual-phones.ts`. It creates per-account virtual phone profiles and provides a home screen, Notes, Calculator, Clock, Files backed by IndexedDB, Settings, a bundled app catalogue, Tasks and Web apps. Phone profiles and app data are saved locally per account in the browser; files are stored per phone. Workspace Settings now contains appearance options, a default phone profile, local storage information, a local phone-data reset action and the sign-out control. The “private workspace is ready” success banner has been removed.

This is a working first-party browser runtime, but it is deliberately limited to bundled GRIX apps. It does **not** yet execute downloaded third-party JavaScript packages, provide signed `.gapp` import/verification, or run ordinary Android APKs. The shared Rust runtime core, signed package format and native Android host remain planned implementation stages. The existing ARMv7/Thumb core, memory/peripheral models, constrained APK/DEX interpreter, private ADB bridge and worker-backed Android test-device foundations remain separate research and compatibility assets.

The existing Device Sandbox still requests worker-backed Android devices. The GRIX-native browser phone does not use that worker queue; keep the two runtime paths clearly labelled and do not imply that a missing Android worker prevents GRIX-native apps from running.
