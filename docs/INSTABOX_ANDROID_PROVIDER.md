# InstaBox Android 14 provider

First real provider behind the GRIXDroid provider service. Written against the current InstaBox docs
(`instabox.sh/docs/use-cases/android`, `/access/desktop`, `/concepts`, `/account/limits`) and the live OpenAPI at
`https://api.instabox.sh/v1/openapi.json`, checked 2026-12-02.

> **Private use only.** InstaBox's terms (2026-12-02) prohibit making the service available to third parties without express permission. The customer
> proxy only admits the single account in `GRIXDROID_INSTABOX_ALLOWED_USER_ID`; see [INSTABOX_CUSTOMER_PROXY.md](INSTABOX_CUSTOMER_PROXY.md).

## What the device is, and is not

- Android 14 running as a container inside its own Firecracker microVM. adb and the desktop are included, `/data` persists.
- **x86_64 only.** Apps that ship only ARM native code do not run (no ARM translation).
- **No Google Play and no Google services.** Sign-in, Maps and push that depend on them do not fully work. Install apps with `adb install`.
- **Software rendering.** Fine for UI testing and automation; slow for games and 3D.
- It is a generic Android 14 image. **Physical Samsung, OPPO and Xiaomi models need real handsets** (see the physical device worker); InstaBox cannot and must not advertise them.
- It does not run on Railway: the Android Emulator/AVD needs KVM and Railway is not a KVM host. The Railway service only holds the API key and calls InstaBox.

## Free plan limits (do not work around them)

One machine in any state (stopped and paused count), one running at once, 4 vCPU / 8 GiB, 20 GiB disk.
A run starts at 120 minutes and may grow with use up to 480; idle pause is 30 minutes. It is **not 24/7**.
Grix therefore caps InstaBox sessions at 7200 seconds and `maxConcurrent` at 1 unless the operator sets
`INSTABOX_ALLOW_PAID_PLAN=true` (a deliberate opt-in; the service otherwise refuses the configuration).

## Spending guard

`create` first calls `GET /v1/usage` and proceeds only if `org.tier` is `free`, `cost.costUSD` and `cost.overageUSD` are 0 and
`machines < limits.maxMachines`. Anything missing counts as "not proven" and nothing is created (`409 INSTABOX_NOT_FREE_SLOT`).
Freestyle VMs are never created by this provider.

## Lifecycle and API mapping

| Grix | InstaBox |
|---|---|
| create | `POST /v1/machines` `{template:'android', name, metadata}` + `Idempotency-Key`; the answer is an operation, the machine id is `machineId` |
| start / pause / resume / stop | `POST /v1/machines/{id}/start|suspend|resume|stop` + `Idempotency-Key` |
| list / get / usage | `GET /v1/machines` (sent with an `Idempotency-Key`), `GET /v1/machines/{id}`, `GET /v1/usage` |
| exec | `POST /v1/machines/{id}/exec` `{argv:[...]}` or `{cmd}`; no idempotency key, never retried automatically |
| desktop | `POST /v1/machines/{id}/desktop` `{action:'start', width:720, height:1280}` |
| stream link | `POST /v1/machines/{id}/desktop/stream` `{viewOnly:false, ttlSeconds:600}` -> `{url, expiresAt}` |

Auth is `X-API-Key`. Every request has a timeout; errors keep InstaBox's `code`, `retryable` and `retryAfterSeconds`.
Stream links are bearer credentials: they are returned once to the authenticated caller, never written to the database
or logs, and only issued for a registered device in state `ready`. InstaBox only lets the machine's creator (a personal key)
make links; a workspace key may get `permission_denied`, in which case readiness reports streaming as not healthy.

## Automatic readiness (`POST /v1/instabox/devices/{id}/verify`)

A device is `provisioning` until all of these pass, in order, within a bounded timeout (default 180 s):

1. machine `running` and its host reachable;
2. `docker exec instabox-android getprop sys.boot_completed` returns `1`;
3. `adb devices` lists a device (if empty, `adb connect 127.0.0.1:5555` once, never while `emulator-5554` is listed),
   `ro.build.version.release` is `14`, and `adb exec-out screencap -p` produces a real PNG;
4. `/data` is writable with free space (write/read round trip). This proves the machine's persistent disk, not Android's internal app data;
5. the desktop starts (720x1280) and a 60 s view-only stream link can be minted (discarded unread).

Pass: the node is registered `ready` through `grixdroid_provider_upsert_node`. Fail: the machine is stopped (files kept) and the node
becomes `unhealthy` with the failed checks, unless `failOpen:true` is sent. Pause, resume or an idle pause moves the node back to
`provisioning` until it is verified again. They do **not** change the original absolute session deadline. On the Free plan,
start/resume must fit before that original 120-minute deadline; an expired session is refused with `409 SESSION_EXPIRED`.
The expiry sweep stops expired paused devices without deleting their persistent machine data. Never pause/resume to reset a runtime limit.

## Service routes (all need `Authorization: Bearer $GRIXDROID_PROVIDER_SERVICE_TOKEN`)

`GET /v1/instabox/usage`, `GET /v1/instabox/machines`, `GET /v1/instabox/machines/{id}`, `POST /v1/instabox/devices`,
`POST /v1/instabox/devices/{id}/verify`, `.../reconcile`, `.../desktop` (`{action:'status'|'start'}`), `POST|DELETE .../stream`, and `POST /v1/sweep-expired`.
Device routes only act on machines registered in `grixdroid_private.provider_nodes`. These are operator routes. Customers use `/v1/customer/instabox/*`, which also require `x-grix-owner-id` and act only on nodes whose `capabilities.ownerId` matches.

## Cloud Devices page: a separate InstaBox section, not the worker queue

The existing queue (`grixdroid_claim_device_request`, `cloud_devices`, WebRTC via MediaMTX) assumes a worker that runs adb locally and publishes video.
An InstaBox phone is reachable only through InstaBox's API and an iframe stream link, so no worker row, `cloud_devices` row or request is created.
Verified, starting and stopped phones of the signed-in user appear in their own **InstaBox Android** section, through the same-origin proxy and
owner checks described in [INSTABOX_CUSTOMER_PROXY.md](INSTABOX_CUSTOMER_PROXY.md). Nothing is shown as ready until `verify` passes.

## Operating it

- Set `INSTABOX_API_KEY` (Railway variable on the provider service). Read-only check: `npm run instabox:validate` (GET machines + usage only).
- Enable the provider in `PROVIDER_POOL_CONFIG_JSON` only after the check shows a free slot; use `maxConcurrent: 1`, `maxSessionSeconds: 7200`, `health: "healthy"`.
- The provider API is exposed through the generated Railway HTTPS service domain on port 8080. Vercel calls it through the same-origin `/api/instabox/*` proxy using the server-only `GRIXDROID_PROVIDER_API_URL` and `GRIXDROID_PROVIDER_SERVICE_TOKEN`; keep both credentials out of browser code. `/healthz` is public and all provider/device routes require the bearer token.
