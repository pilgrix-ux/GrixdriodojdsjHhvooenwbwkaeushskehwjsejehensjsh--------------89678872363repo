# GRIXDroid distributed Android provider pool

## Product configuration

- Registered-device catalogue target: 1,000 (inventory target only; not guaranteed supply).
- Default session: 5 hours.
- Storage: persistent by default.
- Scheduling: balanced across healthy, eligible providers.
- Existing Supabase Auth, owner-scoped cloud-device requests, worker leases, device inventory and WebRTC viewer remain the customer control plane.

## Provider roles and hard boundaries

| Provider | Role | Interactive Android | Persistent storage | Important boundary |
|---|---|---:|---:|---|
| Freestyle | Full Linux VM from a prebuilt GRIX Android snapshot | Yes, after snapshot validation | Yes | Free allowance is 200 vCPU-hours + 400 GiB-memory-hours/month, up to 10 concurrent VMs, 4 vCPU/8 GiB max per VM. A 4-vCPU/8-GiB five-hour session consumes 20 vCPU-hours and 40 GiB-hours; about 10 such sessions exhaust each monthly allowance. |
| InstaBox | Native Android 14 Redroid template in one Firecracker microVM per machine | Yes | Yes, /data | Free plan: one machine; 2-hour initial run, usage-based extension up to 8 hours; 30-minute idle pause. Android is x86_64, software-rendered, no Google Play/Google services. Do not keep alive artificially. |
| GratisVPS | Manually enrolled Linux worker host | Only after host preflight and Android/Binder test | Yes | Free VPS is 2 vCPU/2 GB, one year, no uptime SLA. This is not a provider provisioning API; a human creates it and installs the Grix worker agent. 2 GB is unlikely to host useful Android workloads. |
| GitHub Emuly | Temporary CI Android emulator test job | No customer-interactive session | No | GitHub-hosted job max 6 hours; Free Codespaces quota is 120 compute hours/month. CI jobs are tests, not a persistent remote device. Never expose a CI runner as a user phone. |

The provider adapters deliberately encode these differences. Freestyle requires an operator-built Android snapshot. InstaBox creates its documented android template. GratisVPS is an enrolled agent, not a cloud create API. GitHub Emuly dispatches CI work only and is excluded from interactive session scheduling.

## Session lifecycle

1. Authenticate user and validate device quota in the existing control plane.
2. Create an owner-scoped cloud_device_request with Android version, model, profile, and a five-hour requested lease.
3. Scheduler builds an eligibility set: healthy, interactive Android, persistent storage available, Android version supported, session within provider max, concurrency available, monthly CPU/RAM quota available, and no cooldown.
4. Balanced score is based on provider concurrency utilization and remaining monthly CPU/RAM quota. A provider with unknown quota or health is not eligible.
5. Reserve monthly resource budget before provisioning. Roll back the reservation if provider creation fails.
6. Create or resume the provider runtime using an idempotency key; wait for provider-ready and Android sys.boot_completed.
7. Enrol the runtime as a worker in the existing private worker registry. Reuse existing request leases, device ownership, command queue and streaming gateway.
8. Renew user session leases. At five hours, stop/pause the Android runtime, detach but do not delete persistent storage, close WebRTC, mark the device stopped, and release provider capacity.
9. If a provider stops unexpectedly, mark its node unhealthy, close the stream, preserve the volume reference, and requeue only if a safe retry is possible.

## Data model

grixdroid_private.provider_nodes stores provider node identity, capability snapshots and last-seen timestamps. provider_usage stores monthly resource consumption/reservations. Both tables are private and service-role-only. Provider API tokens, SSH keys, runtime URLs, ADB endpoints and volume paths are secrets and must remain in server-side environment/secret storage; never place them in VITE_ variables or public rows.

## Configuration

Set only the provider credentials needed by the provider adapters:

- FREESTYLE_API_KEY
- FREESTYLE_ANDROID_SNAPSHOT_ID (required; the adapter will not create a blank Linux VM and claim it is Android).
- INSTABOX_API_KEY
- GRIXDROID_GRATISVPS_AGENT_URL
- GRIXDROID_GRATISVPS_AGENT_TOKEN
- GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO, GITHUB_EMULY_WORKFLOW

Also keep the existing server-only Supabase values: SUPABASE_URL, SUPABASE_API_KEY, SUPABASE_SERVICE_ROLE_JWT.

## Safety and quota policy

- Never retry a non-idempotent create after an ambiguous network timeout without checking provider inventory first.
- Do not exceed provider published limits, use multiple accounts to evade quotas, simulate activity to defeat idle limits, or treat a 1-year free VPS as guaranteed permanent service.
- Do not let the 1,000 catalogue target alter maxConcurrent; only live provider quota and health records determine allocatable capacity.
- GitHub Emuly is CI-only. It is never eligible for a persistent interactive session.
- A provider is not marked Android-ready until a worker handshake confirms Android version, ADB health, storage mount and streaming capability.
- Provider free quotas are account-level and may be shared with other projects; configure operator-side safety headroom.

## Current implementation status

The adapter and scheduler modules are an integration foundation. The existing Android Emulator worker is still the only fully integrated customer worker. Before enabling each new provider in production, implement its enrolment handshake into grixdroid_private.workers, confirm the exact provider account limits, verify Binder/ADB/streaming, apply the migration, and run a real end-to-end test. In particular, GratisVPS cannot create a server via API, Freestyle needs a validated Android snapshot, and Emuly cannot provide an interactive five-hour phone.
