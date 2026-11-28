# Android runtime foundation for GRIXDroid

## Decision

Use the GRIX-native runtime as the primary virtual-phone path. It must run GRIX app packages in the web/PWA through WebAssembly and in the Android client through the same shared Rust core, without booting a guest Android system or requiring KVM. Keep Android APK compatibility as a separate, incremental compatibility layer. The official Android Emulator remains an optional worker-backed provider for compatibility tests and apps that need genuine Android framework behaviour. Cuttlefish remains a later, optional provider for AOSP/system-image engineering.

This document describes the Android compatibility-provider lane, not the primary GRIX-native runtime. The GRIX-native runtime is still a planned product layer; the existing Rust/WebAssembly ARM/Dalvik lab is research code and is not yet a full phone runtime or general APK emulator.

## Why this order

| Runtime | Best use | GRIXDroid status |
|---|---|---|
| Official Android Emulator | Install, launch and test ordinary Android apps with ADB | Existing worker implementation; first supported provider |
| Cuttlefish | Test AOSP builds, framework changes and custom system images | Future provider; requires Linux/KVM host and separate lifecycle adapter |
| Physical Android device via ADB | Validate behaviour on real hardware | Existing private ADB bridge |
| Rust/WASM ARM Lab | CPU, memory and constrained Dalvik research | Existing experimental feature; not general APK compatibility |

Cuttlefish is not a drop-in replacement for the current Emulator worker. It has its own host tools and lifecycle, including launch_cvd, instance management and ADB connection discovery. Do not route Cuttlefish requests through AVD-specific commands.

## Target architecture

Keep the browser-facing API and account-scoped control plane provider-neutral:

1. **Web workspace** — create device, choose runtime/profile, show status and stream.
2. **Control plane** — authenticate the owner, enforce quotas, queue work and issue short-lived sessions.
3. **Runtime provider** — an isolated worker adapter responsible for create, boot, health, actions, screenshot/stream, stop and delete.
4. **Persistent storage** — private per-device writable data, retained across normal stop/start.
5. **Streaming gateway** — authenticated browser playback; never expose worker APIs, ADB ports, service-role credentials or host paths to browsers.

The first provider remains the current Android Emulator worker. Add a provider identifier to provisioning metadata only as part of a reviewed database migration; do not silently reinterpret existing device rows.

## Provider contract to implement

A future refactor should isolate runtime-specific commands behind a small contract:

- validateHost(config) — verify required host tools, virtualization and images.
- createDevice(request, storage) — create a runtime instance without sharing another user's writable data.
- startDevice(device) / stopDevice(device) — manage lifecycle without wiping persistent data.
- waitUntilReady(device) — verify Android boot and report truthful capabilities.
- runAdb(device, args) — execute allowlisted ADB operations against the correct instance.
- getDisplay(device) — provide screenshot or streaming input for the viewer.
- deleteDevice(device) — remove only the selected device's runtime and storage after an explicit deletion request.

The web/control-plane contract should not depend on avdmanager, emulator, launch_cvd, or provider-specific serial formats.

## Cuttlefish enablement checklist

Before advertising Cuttlefish as available:

- Provide a dedicated Linux worker with KVM and the host capabilities required by the selected Cuttlefish build.
- Install and pin compatible Cuttlefish host tools and matching AOSP/Cuttlefish images.
- Build an adapter for Cuttlefish launch, instance allocation, console/ADB discovery, stop and cleanup.
- Give every device an isolated instance number, private runtime directory and durable writable data.
- Verify boot completion and expose actual Android build properties; do not fabricate a device model or claim hardware-backed identity.
- Connect its display to the existing authenticated streaming gateway.
- Add provider-specific health checks, quota accounting, crash recovery and integration tests.
- Keep Google Play/GMS out of images unless distribution and hosting rights have been independently established. AOSP/Cuttlefish images do not automatically include licensed Google Play components.

## Free-first development

Use the existing GitHub Actions Android Emulator smoke workflow for short-lived CI verification. It is a test job, not a persistent customer device host. Do not keep CI jobs running to simulate unlimited free sessions.

A persistent worker requires a host with suitable virtualization, CPU/RAM, durable storage and network capacity. The software can be open source while hosting still has operating costs. Start with one worker and one concurrent device; measure boot time, memory, CPU, storage growth and session stability before increasing quotas.

## Security and integrity boundaries

- Keep Supabase secret/service-role credentials and worker tokens server-side.
- Keep worker and ADB endpoints private; route user actions through owner-scoped control-plane authorization.
- Enforce per-account concurrency, session lifetime, storage and bandwidth limits.
- Do not implement fingerprint spoofing or attempts to evade Google Play Integrity, device certification or app security checks.
- For tests that require genuine physical-device assurance, use an actual certified physical device under the appropriate test setup.

## Current implementation truth

The repository already contains:
- An Android Emulator worker using Android SDK AVDs.
- Account-scoped provisioning and device/action tables.
- Persistent AVD directories on the worker host.
- APK upload/install and browser device controls.
- A private ADB bridge for attached physical devices or existing emulators.
- A temporary Android Emulator CI smoke workflow.

The repository does **not** yet contain:
- A Cuttlefish runtime adapter.
- An enrolled durable production worker host.
- A configured public streaming gateway and production customer session service.

Keep the UI honest: show a runtime as available only when a healthy worker advertises that provider and the required image/toolchain is installed.

### OEM firmware targets

Samsung One UI, OPPO ColorOS and Xiaomi HyperOS are not properties that can be reconstructed by changing an AVD name, manufacturer string or resolution. GRIXDroid treats the Galaxy S22/S23/S24 family, OPPO Find X8 Pro and Xiaomi 14 Ultra as physical-device targets. A future `android-physical` worker must read the connected handset's manufacturer, model, Android release/API level and `ro.build.fingerprint` through ADB and advertise only the exact observed model/version pair. The database rejects OEM targets from `android-emulator` workers. A real-device pool also needs session isolation, data reset/cleanup, secure remote ADB and streaming before it can safely serve multiple accounts. The existing local ADB bridge is for a developer's own connected device; it is not that multi-tenant provider.
