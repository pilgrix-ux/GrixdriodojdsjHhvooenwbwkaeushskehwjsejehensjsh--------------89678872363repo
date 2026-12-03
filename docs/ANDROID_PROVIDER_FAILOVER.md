# Android provider failover: Nredroid, Cuttlefish and Emuly

## Architecture

GRIXDroid uses one device manager/control plane with independent Android runtime workers. The first provider-selection layer now recognizes three primary runtime types:

- **Nredroid** — containerized Android for multi-instance Linux hosts. It is a strong candidate for higher device density when the host kernel, storage and GPU are suitable.
- **Cuttlefish** — virtual Android devices on a Linux host with KVM. It includes a browser WebRTC viewer and is useful for AOSP/platform-level device testing.
- **Emuly** — Android Emulator AVD running inside GitHub Codespaces. It is the free-quota development/temporary worker option, not a production compute fleet.

Existing `redroid`, generic `android-emulator` and physical worker types remain recognized for compatibility.

These are not interchangeable runtimes. Each worker must be installed, independently enrolled, healthy and reporting real capacity before the scheduler can choose it. The selector does not create a host, install a runtime, or move device data.

## Runtime comparison

| Area | Nredroid | Cuttlefish | Emuly |
|---|---|---|---|
| Runtime model | Android in privileged Linux containers | Virtual Android device with virtual hardware | Android Emulator AVD |
| Host requirements | Linux kernel with Binder support; GPU acceleration needs compatible host GPU/driver | Linux host with working KVM | GitHub Codespaces machine with KVM support |
| Multiple devices | Designed for multiple container instances on one host | Supports multiple virtual devices on a host | Limited by Codespaces machine and account quotas |
| Browser streaming | **Not currently built in upstream**; upstream README says Cuttlefish-derived WebRTC integration is planned | Built-in WebRTC browser viewer | Emuly browser interface |
| Input/control | ADB/scrcpy or a GRIXDroid streaming/control adapter must be supplied | WebRTC viewer and Cuttlefish tooling | ADB/scrcpy and Emuly interface |
| Persistent data | Host-mounted `/data` volume | Host-backed device storage/overlays | Codespace disk persists when stopped, until deleted/retention rules apply |
| Google services | GMS packages can be integrated; this does not guarantee Play certification or Play Integrity | AOSP images are not automatically Google Play certified | Depends on the selected emulator image |
| Best fit | Multi-instance candidate once host and streaming adapter exist | Browser-accessible AOSP worker when KVM host exists | Free, limited-hours development worker |

### Important Nredroid facts

Nredroid's upstream documentation describes a GPU-accelerated Android-in-cloud solution that can run multiple instances using Docker, Podman or Kubernetes on Linux. It requires kernel support (including Binder; ashmem requirements vary by Android version), and typical deployment uses a privileged container with a persistent `/data` mount. Never expose its ADB port directly to the public internet.

The upstream Nredroid README currently says its WebRTC integration, including the HTML frontend/backend and virtual HAL work, is **planned**. Therefore GRIXDroid must not assume Nredroid can stream to a browser merely because its Android container is running. A Nredroid worker must advertise verified capabilities such as `browser-stream`, `touch`, `keyboard`, `audio` and `clipboard` only after the corresponding adapter has actually passed checks. The selector now enforces requested capabilities and will reject a Nredroid worker that does not advertise them.

Nredroid is part of the redroid ecosystem, not a completely different Android technology. Keep the existing Redroid adapter available while benchmarking Nredroid; don't assume switching the label or image automatically fixes performance or compatibility.

## Selection and failover behaviour

The provider-selection module:

1. Keeps the current provider while it remains healthy and has sufficient quota/capacity.
2. Rejects workers that are offline, have stale heartbeats, are full, draining, in maintenance, below the minimum remaining quota, or lack any requested capability.
3. Recognizes Nredroid as a provider type and gives it a priority between Cuttlefish and Emuly when it is eligible.
4. Requires Nredroid to explicitly advertise browser-streaming and required input/audio capabilities before it can be selected for a browser session.
5. Selects another eligible provider when the current worker is unavailable or its quota is exhausted.
6. Returns a data-continuity classification rather than claiming cross-runtime migration is seamless.

The priority is a scheduling default, not a performance benchmark. A provider can override it with an explicit numeric priority. The healthiest provider that meets the requested capability and capacity constraints wins.

This remains a **selection foundation**, not a production integration with Supabase worker registration, a Codespaces lifecycle API, Nredroid provisioning, Cuttlefish enrollment, quota telemetry, lease handoff or the device UI. The existing worker queue currently registers `android-emulator` workers; provider-specific registration and capability reporting still need to be wired into that path.

## Critical data limitation

Android Emulator AVD userdata, Cuttlefish userdata and Nredroid/Redroid `/data` are not interchangeable raw disk formats. They can differ in partition layout, encryption, Android version and hardware configuration. Do not copy one runtime's raw userdata image over another and claim the apps and sessions migrated.

The safe first failover contract is:

- Preserve the old provider's persistent volume and mark it suspended; do not delete it merely because its compute quota is exhausted.
- Start a destination device on the next eligible provider.
- Restore only user-exported files, APKs and app data supported by the relevant Android/app backup mechanisms.
- Require sign-in again where credentials or app-private state cannot be migrated safely.
- Keep the original volume available for same-provider resume, subject to the host/provider's quota and retention policy.

Seamless cross-runtime migration needs a tested, runtime-specific migration adapter and compatibility matrix. It is not implemented by the selector.

## Free-compute and infrastructure boundaries

- Emuly consumes GitHub Codespaces monthly core-hours; the allowance is not a guaranteed 4–5 hours every day. A four-core Codespace consumes four core-hours for each wall-clock hour. Stopping preserves the Codespace disk; deleting it does not.
- Nredroid is open source, but it does not supply a free Linux host, GPU, disk or bandwidth. Docker/Kubernetes do not create compute capacity. A suitable Linux kernel and, for GPU acceleration, compatible host GPU/driver are required.
- Cuttlefish is open source, but it also needs a Linux KVM host and real CPU/RAM/disk/network resources.
- Railway and Supabase remain the control plane; they do not provide the Android KVM/GPU host.

## Implementation status

Implemented in this branch:
- Provider selection recognizes `nredroid`.
- Nredroid is eligible only when it is online, has fresh heartbeat/capacity/quota and advertises all requested capabilities.
- Tests cover Nredroid selection when browser streaming is advertised and rejection when it is not.
- Existing Emuly/Cuttlefish selection and explicit data-continuity classifications remain.

Not yet implemented:
- Actual Nredroid worker image/host provisioning and enrollment.
- Browser streaming, audio, touch, keyboard, clipboard and resize adapter for Nredroid.
- Supabase schema/worker queue integration, heartbeat/quota reporting and lease transfer.
- Automated cross-runtime backup/restore.
- End-to-end device session tests and production deployment.

## Verification

Run the selector tests with:

    node --test server/provider-failover.test.mjs

Do not expose a provider as available until it sends a fresh heartbeat, declares real capacity and advertises capabilities that have been verified end to end.
