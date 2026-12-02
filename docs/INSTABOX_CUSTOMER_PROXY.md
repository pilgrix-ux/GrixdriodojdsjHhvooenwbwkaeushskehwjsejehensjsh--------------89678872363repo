# InstaBox customer experience: proxy, ownership and routing

> **Private testing only.** InstaBox's terms (checked 2026-12-02) allow access for the customer and its authorized users and prohibit making the
> service available to third parties unless expressly permitted. The Free InstaBox integration is therefore limited to **one trusted GRIXDroid
> owner account**, set with `GRIXDROID_INSTABOX_ALLOWED_USER_ID`. Do not use it to expose hosted phone sessions to other customers unless InstaBox
> gives explicit permission or the account is on a plan that allows it; lifting the restriction is a deliberate code and configuration change.

The trusted owner sees their own InstaBox Android 14 phones in a separate **InstaBox Android** section of the Android Devices page
(`src/instabox-devices.ts`). It is not part of the worker/WebRTC queue: no `public.cloud_devices`, `cloud_device_requests` or
`grixdroid_private.workers` rows are created. Phones live only in `grixdroid_private.provider_nodes`.

## Request path

```
Browser  --Bearer Supabase access token-->  /api/instabox/...   (Vercel Function, api/instabox/[...path].mjs)
         Function: 1. GET {SUPABASE_URL}/auth/v1/user  (apikey = publishable key, Authorization = the user's token)
                      then user.id must equal GRIXDROID_INSTABOX_ALLOWED_USER_ID (case-insensitive), else 403 account_not_allowed
                   2. fixed method + route allowlist, body rebuilt from whitelisted fields, 2 KiB cap, per-route timeouts
                   3. GRIXDROID_PROVIDER_API_URL/v1/customer/instabox/...  with the service token and  x-grix-owner-id: <validated user id>
Railway provider service  -> checks capabilities.ownerId on the registry node, then calls InstaBox
```

The token is validated by Supabase, never decoded locally. The owner id is the `id` of Supabase's response and nothing else; a body field,
query string or browser header cannot set it. The browser cannot choose a provider, a machine outside its own, or an upstream URL.

| Browser route | Method | Notes |
|---|---|---|
| `/api/instabox/usage` | GET | plan facts only (`canCreate`, reason); no cost figures |
| `/api/instabox/devices` | GET, POST | list own phones; create (one per account on the Free plan) |
| `/api/instabox/devices/{id}/start|pause|resume|stop|reconcile` | POST | owner checked first |
| `/api/instabox/devices/{id}/verify` | POST | runs readiness with `failOpen` and a 45 s cap; the UI repeats it while the phone is starting |
| `/api/instabox/devices/{id}/stream` | POST, DELETE | short-lived iframe link / revoke; only for a verified phone |

Everything else is 404 or 405. The raw provider list `/v1/instabox/machines` is never proxied. Any other signed-in user receives `403 account_not_allowed` before the provider is contacted; an invalid token is still `401`. Inside the provider service, tenant ownership is checked as well, so a second allowlisted account in the future would still only see its own phones. A machine that is not the caller's, does not exist, or
has no owner answers the same `404 DEVICE_NOT_FOUND`. Responses carry `Cache-Control: no-store` and no CORS headers; cross-origin `Origin` values are refused.

Stream links are returned once to the owner, held only in the iframe, never written to the registry or any log, and dropped when they expire or the panel is closed.
A resumed or restarted phone returns to `provisioning` and shows as verified only after the readiness checks pass again.

## Vercel environment (server-only; never `VITE_`)

| Name | Required | Value |
|---|---|---|
| `GRIXDROID_INSTABOX_ALLOWED_USER_ID` | yes | Supabase auth user id (UUID) of the single trusted owner. Server-only; no `VITE_` copy exists. Missing or malformed means not configured |
| `GRIXDROID_PROVIDER_API_URL` | yes | HTTPS origin of the Railway provider API, no path |
| `GRIXDROID_PROVIDER_SERVICE_TOKEN` | yes | same value as the Railway variable, 32+ characters |
| `SUPABASE_URL` | no | falls back to `VITE_SUPABASE_URL`, then the project's public URL |
| `SUPABASE_PUBLISHABLE_KEY` | no | falls back to `VITE_SUPABASE_PUBLISHABLE_KEY`, then the public key already in the browser bundle |

Without the first three, `/api/instabox/*` answers `503 not_configured` before Supabase or the provider is contacted (it never falls back to allowing every user) and the section says Android 14 phones are not set up yet. Existing pages are unaffected.

## Railway routing

Vercel cannot reach `*.railway.internal`, so the proxy needs a reachable HTTPS address for the provider service. The service currently has no domain; this branch does not
create one. When the operator is ready: generate a public domain for `grixdroid-providers` (it listens on `PORT`, default 8080), set `GRIXDROID_PROVIDER_API_URL` to it in Vercel,
and keep the bearer service token as the only credential. Every route except `/healthz` answers 401 without it. Rotate by changing the Railway variable and the Vercel variable together.
Customer routes additionally require `x-grix-owner-id` to be a UUID.

Railway service variables used: `INSTABOX_API_KEY`, `PROVIDER_POOL_CONFIG_JSON` (InstaBox enabled, `maxConcurrent: 1`, `maxSessionSeconds: 7200`),
`GRIXDROID_PROVIDER_SERVICE_TOKEN`, `SUPABASE_URL`, `SUPABASE_API_KEY`, `SUPABASE_SERVICE_ROLE_JWT`. Leave `INSTABOX_ALLOW_PAID_PLAN` unset.

## Limits to know

- The Free plan allows one machine on the whole InstaBox account, and this integration serves one trusted owner.
- Runs are at most 2 hours with a 30 minute idle pause. Not 24/7.
- Stream links need the machine creator's personal API key; with a workspace key InstaBox may answer `permission_denied` and the phone will not verify.
- The catch-all function file and its `maxDuration` setting in `vercel.json` have been exercised with in-process tests only, not on a Vercel deployment.
