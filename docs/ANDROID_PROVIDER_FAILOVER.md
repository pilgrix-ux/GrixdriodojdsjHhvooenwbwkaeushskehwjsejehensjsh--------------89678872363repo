# GRIXDroid Android provider integration and failover

## Architecture

GRIXDroid has one provider service and a private Supabase provider registry. Each Android runtime is an independently enrolled worker. The scheduler can provision on a healthy eligible provider; failover provisions a replacement on another provider and preserves the original node/storage for recovery.

The current provider service supports:
- **Nredroid** — an enrolled Linux/Docker host running Android containers.
- **InstaBox and Freestyle** — external VM providers already supported by the service.
- **GitHub Emuly** — a GitHub Actions dispatch adapter for CI tasks only. It is not a persistent interactive phone.
- Existing Android Emulator and physical-device workers remain separate worker-queue paths.

**Cuttlefish is not yet wired into the current provider-service adapter registry.** Its KVM/WebRTC runtime remains a candidate for a later enrolled-host adapter, not a currently selectable production provider.

## Nredroid runtime

Nredroid/redroid is Android in Linux containers. It can run multiple Android instances on one Linux host, but it does not supply the host, GPU, storage or bandwidth. It requires compatible kernel features including Binder/BinderFS; GPU acceleration additionally requires a compatible host GPU and driver. Its upstream README describes WebRTC streaming as planned rather than a shipped built-in feature.

### What this branch now implements

- `NredroidAgentAdapter` in `server/provider-adapters.mjs` connects the provider service to an independently enrolled Nredroid worker.
- `server/nredroid-worker-agent.mjs` is the Linux host agent. It checks Docker and Binder availability, creates Android 14–17 containers, allocates a persistent host `/data` directory for each device, binds ADB only to host loopback, and applies per-device CPU/memory limits.
- Container pause, resume, start, stop and remove operations are exposed through an authenticated agent API. Removing a container deliberately retains its data directory.
- Provider-service routes are available under `/v1/nredroid/*`, while generic provisioning and failover remain available under `/v1/provision` and `/v1/failover`.
- The service checks the enrolled host's live Docker/Binder health before allowing Nredroid provisioning.
- Supabase migration `20261203100000_grixdroid_nredroid_provider.sql` allows `nredroid` in the private provider inventory and usage ledger.
- Nredroid cannot be marked ready until a real browser-streaming adapter exists. The current adapter deliberately reports that capability as unsupported, and both automated readiness and the manual ready transition fail closed. A healthy Android container alone is not a usable browser phone.

### Host setup

Use a Linux host with Docker and Binder/BinderFS support. On Ubuntu, the upstream redroid setup commonly starts with:

    sudo apt install linux-modules-extra-$(uname -r)
    sudo modprobe binder_linux devices="binder,hwbinder,vndbinder"
    ls -l /dev/binder* /dev/binderfs

Install Docker and ensure the Docker daemon is running. The agent uses privileged Android containers; only run it on a host you control.

Set a long random token (at least 32 characters) on both the host agent and the provider service. Example host environment:

    GRIXDROID_NREDROID_AGENT_TOKEN=<same-long-random-secret>
    GRIXDROID_NREDROID_AGENT_HOST=127.0.0.1
    GRIXDROID_NREDROID_AGENT_PORT=8091
    GRIXDROID_NREDROID_DATA_ROOT=/var/lib/grixdroid/nredroid
    GRIXDROID_NREDROID_GPU_MODE=guest
    GRIXDROID_NREDROID_DEVICE_CPUS=2
    GRIXDROID_NREDROID_DEVICE_MEMORY_GIB=3

Start the host agent from this repository:

    npm run nredroid-agent

The default bind address is loopback. If the provider service runs on another machine, connect them through a private network/VPN or a TLS reverse proxy with network restrictions. Do **not** expose the agent, Docker control, or ADB ports directly to the public internet. ADB is bound to `127.0.0.1` on the worker host only.

On the provider-service host, configure the same token and private agent URL. Add Nredroid to `PROVIDER_POOL_CONFIG_JSON`, for example:

    [
      {
        "id": "nredroid",
        "enabled": true,
        "health": "healthy",
        "maxConcurrent": 2,
        "maxSessionSeconds": 18000,
        "vcpusPerDevice": 2,
        "memoryGibPerDevice": 3,
        "monthlyVcpuHours": 100,
        "monthlyMemoryGibHours": 150,
        "remainingVcpuHours": 100,
        "remainingMemoryGibHours": 150
      }
    ]

These quota numbers are operator-configured limits, not live cloud credits. Set them to match the actual host and your own resource budget. The host agent independently applies the configured per-device CPU and memory limits.

### Apply the database migration

Apply `supabase/migrations/20261203100000_grixdroid_nredroid_provider.sql` to the connected Supabase project before enabling Nredroid. Provider registry RPCs remain service-role-only; never expose the service-role key or worker token to the browser.

### Provider API

All routes below require the provider service bearer token:

- `GET /v1/nredroid/health` — live host Docker/Binder health.
- `GET /v1/nredroid/devices` — containers enrolled by this agent.
- `POST /v1/nredroid/devices` — create an Android container and register it as provisioning.
- `GET /v1/nredroid/devices/{id}` — read the worker's container state.
- `POST /v1/nredroid/devices/{id}/verify` — verify Android boot, ADB and persistent storage.
- `POST /v1/nredroid/devices/{id}/start|pause|resume|stop` — lifecycle.
- `POST /v1/provision` — generic scheduler provisioning.
- `POST /v1/failover` — provision a replacement on a different eligible provider.

### Browser streaming is still a blocker

The host agent can boot Android and verify ADB/storage. It does **not** yet run the GRIXDroid scrcpy-to-WHIP/WebRTC pipeline, expose a browser stream URL, or provide browser touch/keyboard/clipboard/audio control. The existing Nredroid upstream README also says its Cuttlefish-derived WebRTC work is planned. For that reason:

- The dedicated `/v1/nredroid/devices` route may provision Nredroid for host/runtime testing with browser-stream requirements explicitly disabled, but it remains `provisioning`, not `ready`.
- Normal `/v1/provision` requests and `/v1/failover` require browser streaming by default, so they will not choose Nredroid until its stream adapter is actually implemented and advertised.
- The provider service returns `NREDROID_STREAM_ADAPTER_NOT_READY` if anything tries to mark it ready prematurely.
- The Nredroid `/stream` route returns `NREDROID_STREAM_GATEWAY_NOT_READY`.
- A health URL by itself is not enough. A future adapter must create and revoke authenticated stream sessions, verify live video, and wire touch/keyboard/audio/clipboard before this gate can be removed.

## Provider failover and persistent data

`POST /v1/failover` accepts the failed `providerId` and `externalId` plus the new session request. It excludes the failed provider, provisions on another eligible provider, and marks the old node `cooldown` after the replacement exists. The old node's registry metadata and persistent volume are retained. The endpoint does not copy Android userdata.

Android Emulator AVD userdata, Cuttlefish userdata and Nredroid/Redroid `/data` are not interchangeable raw disk formats. Cross-runtime failover therefore returns `reinstall-and-restore-supported-data-only`: restore supported exports/APKs and sign in again where app-private state cannot be migrated. Same-provider resume remains the preferred way to keep a device's installed apps and data.

This is an explicit failover operation, not yet a background auto-failover controller. A monitor still needs to detect a failed session, decide when to invoke the endpoint, and reconnect the client to the new device.

## Other runtime comparison

| Runtime | Strength | Requirements and limitation |
|---|---|---|
| Nredroid | Multi-container Android instances; persistent host-mounted data | Linux + Binder + Docker; browser stream/control adapter not implemented in this branch |
| Cuttlefish | Full virtual Android device; upstream browser WebRTC viewer | Linux KVM host; provider-service adapter/enrollment not implemented here |
| Emuly | Convenient free-quota development experiment | GitHub Codespaces quota is monthly core-hours, not guaranteed daily hours; current GitHub adapter is CI dispatch only, not a persistent interactive device |

Neither an open-source runtime nor Kubernetes supplies free compute. Railway/Supabase are control-plane services, not Android KVM/GPU hosts. GitHub Codespaces Free allowance is finite and four-core machines consume four core-hours per wall-clock hour.

## Verification

Run the focused provider tests:

    node --test server/nredroid-worker-agent.test.mjs server/provider-adapters.test.mjs server/provider-scheduler.test.mjs server/provider-pool.test.mjs server/provider-service.test.mjs server/provider-registry.test.mjs

The GitHub Actions workflow `.github/workflows/provider-pool-tests.yml` runs the same focused suite on pull requests. A successful test run does not replace testing on a real Linux/Binder host or an end-to-end browser stream test.
