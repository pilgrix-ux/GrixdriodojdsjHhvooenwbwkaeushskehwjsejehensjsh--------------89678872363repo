# GRIXDroid provider service

This is a separate, private Railway service. It is not the Vite website and must not be exposed through a browser bundle.

## Required Railway variables

- `GRIXDROID_PROVIDER_SERVICE_TOKEN`: random bearer token, at least 32 characters.
- `SUPABASE_URL`: URL for project `olbqxgnhozafcckcoapx`.
- `SUPABASE_API_KEY`: server-only Supabase secret API key (`sb_secret_...`), sent in the `apikey` header. Never use a publishable/anon key for this service.
- `SUPABASE_SERVICE_ROLE_JWT`: optional compatibility setting only for legacy anon API keys. It must be a genuine three-part JWT. When `SUPABASE_API_KEY` is an `sb_secret_...` key, leave this unset: Supabase's API gateway derives the short-lived service-role JWT from the secret key.
- `PROVIDER_POOL_CONFIG_JSON`: JSON array of operator-verified capacity/health records. Defaults to an empty array, which is safe but will not provision devices.
- `INSTABOX_API_KEY`: separate InstaBox credential.
- `FREESTYLE_API_KEY`: separate Freestyle credential.
- `FREESTYLE_ANDROID_SNAPSHOT_ID`: required before Freestyle can be enabled.

Do not reuse one provider's key for another provider. Do not add these values to Vite/VITE_ variables or commit them. A publishable key or a malformed/placeholder JWT will not authorize the private provider-registry RPCs.

## Provider configuration

Each enabled entry must explicitly supply: `id` (`instabox` or `freestyle`), `enabled`, `health`, `interactiveAndroid`, `persistentStorage`, `maxConcurrent`, `running`, `maxSessionSeconds`, `vcpusPerDevice`, `memoryGibPerDevice`, `monthlyVcpuHours`, `monthlyMemoryGibHours`, `remainingVcpuHours`, and `remainingMemoryGibHours`. Only enter capacity values confirmed in the provider account/dashboard. Unknown quota or health must not be represented as healthy capacity.

For InstaBox's documented free-plan boundary, do not configure more than one concurrent machine or a two-hour (7200 s) session; the service refuses larger values unless `INSTABOX_ALLOW_PAID_PLAN=true`. Respect its idle pause and usage rules. Run `npm run instabox:validate` (read-only) before enabling it. Freestyle must have a validated Android snapshot before enabling it. The scheduler rejects disabled/unhealthy providers and enforces configured limits.

## API

- `GET /healthz`: unauthenticated Railway health check only.
- `GET /v1/providers`: configured providers and registered nodes.
- `POST /v1/provision`: allocate a provider runtime.
- `POST /v1/readiness`: mark a node ready only after all four checks are true: bootCompleted, adbHealthy, storageMounted, streamingHealthy.
- `POST /v1/unhealthy`: mark a node unhealthy.
- `POST /v1/lifecycle`: start, pause, resume or stop a runtime.
- `POST /v1/sweep-expired`: pause/stop expired sessions.
- `/v1/instabox/*`: InstaBox usage, machine list/get, device provisioning, `verify` (automatic readiness), `reconcile`, desktop and short-lived stream links. See [InstaBox Android provider](INSTABOX_ANDROID_PROVIDER.md).

All API routes except `/healthz` require `Authorization: Bearer <GRIXDROID_PROVIDER_SERVICE_TOKEN>`. Provisioning is not a complete customer phone experience until provider-specific worker enrolment, ADB, persistent storage and WebRTC streaming are connected and tested end to end.
