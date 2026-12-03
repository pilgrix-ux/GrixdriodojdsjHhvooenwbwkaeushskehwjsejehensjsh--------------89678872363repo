# Android provider failover: Emuly and Cuttlefish

## Can they work together?

Yes, as two independent Android worker providers behind the same GRIXDroid control plane.

- Emuly runs an Android Emulator AVD inside a user's GitHub Codespace. It is a useful zero-cost development and short-session worker, but its compute and storage allowances are limited and shared with that user's other Codespaces.
- Cuttlefish runs a virtual AOSP device on a Linux host with working KVM. It supports multiple concurrent virtual devices on one host and includes browser WebRTC interaction. It is the preferred destination when a registered Cuttlefish host is healthy and has capacity.

They do not run inside each other, and Cuttlefish does not automatically appear when an Emuly Codespace stops. GRIXDroid must have a separately installed, enrolled and online Cuttlefish worker before it can take over.

## Runtime comparison

| Area | Emuly | Cuttlefish |
|---|---|---|
| Android base | Android Emulator AVD; current Emuly project documents Android 16 | AOSP virtual device; available builds depend on selected image |
| Host | GitHub Codespaces | Linux host with KVM |
| Free compute | Uses included Codespaces allowance; project reports about 30 four-core hours/month on GitHub Free | Software is open source; compute host is not supplied for free |
| Multi-device | Constrained by Codespaces account quotas and machine capacity | Native multi-instance support on one host |
| Browser access | Emuly web interface/API; ADB and scrcpy options | Built-in WebRTC web interface |
| Persistence | Stopping a Codespace preserves its disk until it is deleted; quota exhaustion can prevent restarting | Persistent writable device overlays/host volumes, subject to host storage |
| Google Play | Must be verified against the selected AVD image | AOSP Cuttlefish is not automatically a certified Google Play device |
| Best use | Free development and limited interactive sessions | Higher-fidelity AOSP engineering and multi-instance operation when KVM hardware exists |

Cuttlefish is not automatically better for every third-party app. It aims for high Android framework fidelity, but its hardware HAL differs from physical phones and it is not a certified physical device. Emuly uses the standard Android Emulator, which may be more convenient for app testing and Google Play-enabled images when those images are installed and permitted.

## Failover behaviour

The first implementation adds a provider-selection module and tests. It:

1. Keeps a healthy current provider to avoid unnecessary device restarts.
2. Marks a provider ineligible when it is offline, stale, full, draining, missing required capabilities or below the minimum remaining quota.
3. Selects an eligible Cuttlefish provider when the Emuly provider is exhausted or unavailable.
4. Returns an explicit data-continuity classification instead of claiming that the device migrated seamlessly.

This is a selection foundation, not yet a production integration with Supabase worker registration or a Codespaces lifecycle API. The existing worker queue currently registers android-emulator workers. Provider-specific enrollment, quota reporting, lease handoff and UI status still need integration.

## Critical data limitation

An Android Emulator AVD userdata image and a Cuttlefish userdata image are not interchangeable. They use different runtime layouts and may use different Android builds, partitions, encryption and hardware configuration. Do not copy one provider's raw userdata disk over the other and claim continuity.

The safe first failover contract is:

- Preserve the original provider's persistent volume and mark it suspended; never delete it merely because its quota is exhausted.
- Start a destination device on the next eligible provider.
- Restore only user-exported files, APKs and app data that the app/Android backup mechanisms explicitly support.
- Require apps to sign in again when credentials cannot be migrated safely.
- Keep the old provider volume available for a later same-provider resume, subject to its quota and retention policy.

Seamless cross-runtime migration requires a tested migration adapter and explicit compatibility matrix. It is not part of this initial module.

## Infrastructure boundary

- Emuly's free Codespaces allowance is monthly core-hours, not a guaranteed 4–5 hours every day. GitHub stops Codespaces use when included compute or storage is exhausted unless billing is configured.
- Cuttlefish requires a Linux host with KVM. It can run multiple devices, but does not supply free CPU, RAM, GPU, disk or bandwidth. GitHub Actions macOS emulator smoke tests are temporary CI and are not a substitute for a persistent Cuttlefish worker.
- Railway and Supabase remain the control plane; they do not provide the KVM host or Android compute.

## Verification

Run the provider-selection tests with:

    node --test server/provider-failover.test.mjs

Do not expose a provider as available until it sends a fresh heartbeat, declares actual capacity and advertises verified streaming/input capabilities.
