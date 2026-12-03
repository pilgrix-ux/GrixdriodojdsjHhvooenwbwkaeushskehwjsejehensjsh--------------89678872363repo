import { randomUUID } from 'node:crypto';

const required = (value, name) => { if (!value) throw new Error(name + ' is required.'); return value; };

const DEFAULT_TIMEOUT_MS = 30_000;

async function request(url, { token, apiKey, method = 'GET', body, headers = {}, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    if (cause?.name === 'TimeoutError' || cause?.name === 'AbortError') {
      const error = new Error('Provider request timed out after ' + timeoutMs + ' ms: ' + method + ' ' + new URL(url).pathname);
      error.code = 'PROVIDER_TIMEOUT';
      error.status = 504;
      throw error;
    }
    const error = new Error('Provider request could not be sent: ' + (cause?.message || 'network error'));
    error.code = 'PROVIDER_NETWORK_ERROR';
    error.status = 502;
    throw error;
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 2000) }; }
  if (!response.ok) {
    // InstaBox wraps errors as { error: { code, message, retryable, retryAfterSeconds } }.
    const envelope = data && typeof data.error === 'object' && data.error ? data.error : null;
    const error = new Error(envelope?.message || data?.message || (typeof data?.error === 'string' ? data.error : '') || ('Provider request failed: ' + response.status));
    error.status = response.status;
    if (envelope?.code) error.code = envelope.code;
    if (envelope?.retryable !== undefined) error.retryable = Boolean(envelope.retryable);
    if (envelope?.retryAfterSeconds) error.retryAfterSeconds = envelope.retryAfterSeconds;
    error.providerResponse = data;
    throw error;
  }
  return data;
}

export class FreestyleAdapter {
  id = 'freestyle';
  kind = 'kvm';
  interactiveAndroid = true;
  persistentStorage = true;
  supportsPause = true;
  maxSessionSeconds = 5 * 60 * 60;

  constructor({ apiKey = process.env.FREESTYLE_API_KEY, snapshotId = process.env.FREESTYLE_ANDROID_SNAPSHOT_ID, baseUrl = 'https://api.freestyle.sh', fetchImpl } = {}) {
    this.apiKey = apiKey;
    this.snapshotId = snapshotId;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  async create({ deviceId, sessionSeconds = this.maxSessionSeconds, metadata = {} }) {
    required(this.apiKey, 'FREESTYLE_API_KEY');
    required(this.snapshotId, 'FREESTYLE_ANDROID_SNAPSHOT_ID');
    const data = await request(this.baseUrl + '/v5/vms', {
      token: this.apiKey, method: 'POST', fetchImpl: this.fetchImpl,
      body: {
        snapshotId: this.snapshotId,
        slug: 'grix-' + String(deviceId || randomUUID()).slice(0, 24),
        maxRunSeconds: Math.min(this.maxSessionSeconds, sessionSeconds),
        metadata: { app: 'grixdroid', provider: this.id, ...metadata },
        firewall: { rules: [{ action: 'allow', source: {}, destination: { public: true } }] },
      },
    });
    return { externalId: data.vmId || data.id || data.vm?.id, state: data.state || 'starting', raw: data };
  }

  async get(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id), { token: required(this.apiKey, 'FREESTYLE_API_KEY'), fetchImpl: this.fetchImpl }); }
  async start(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id) + '/start', { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'POST', body: {}, fetchImpl: this.fetchImpl }); }
  async pause(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id) + '/pause', { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'POST', body: {}, fetchImpl: this.fetchImpl }); }
  async exec(id, command, timeoutMs = 120000) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id) + '/exec-await', { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'POST', body: { command, timeoutMs }, fetchImpl: this.fetchImpl }); }
  async stop(id) { return this.exec(id, 'sudo poweroff').catch(() => this.get(id)); }
  async delete(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id), { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'DELETE', fetchImpl: this.fetchImpl }); }
}

const MACHINE_ID = /^m_[a-z2-7]{26}$/;
const TERMINAL_OPERATION_STATES = new Set(['succeeded', 'failed']);
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Documented InstaBox facts that Grix relies on. Verified against instabox.sh/docs on 2026-12-02. */
export const INSTABOX_ANDROID_FACTS = Object.freeze({
  template: 'android',
  androidVersion: '14',
  architecture: 'x86_64',
  googlePlayServices: false,
  // InstaBox's Redroid image does not include a Play Protect-certified Google system image.
  playProtectCertification: 'not-provided',
  rendering: 'software',
  containerName: 'instabox-android',
  adbFallbackAddress: '127.0.0.1:5555',
  desktop: Object.freeze({ width: 720, height: 1280 }),
  appCompatibility: Object.freeze({
    whatsapp: Object.freeze({
      native: 'unsupported-environment',
      note: 'WhatsApp states that rooted phones and custom ROMs are not supported. This Redroid Android container is not a manufacturer stock ROM or Play Protect-certified handset, so native WhatsApp support cannot be promised.',
      webUrl: 'https://web.whatsapp.com',
      webLabel: 'WhatsApp Web',
    }),
    tiktok: Object.freeze({
      native: 'arm64-only-risk',
      note: 'This device is x86_64 only. TikTok is reported as ARM64-only in some Android emulator environments; install only an official build that explicitly supports x86_64. ARM-only builds will not run without an ARM translation layer.',
      webUrl: 'https://www.tiktok.com',
      webLabel: 'TikTok web',
    }),
    youtube: Object.freeze({
      native: 'limited',
      note: 'The native app may lack features that depend on Google Play services. The official web player is available in Chrome.',
      webUrl: 'https://m.youtube.com',
      webLabel: 'YouTube web',
    }),
  }),
  compatibilityNote: 'Apps requiring Google Play services, Play Integrity/device certification, ARM-only native libraries or hardware graphics may fail or have reduced functionality. Do not spoof certification or device identity.',
  freePlan: Object.freeze({ machines: 1, runningAtOnce: 1, initialRunSeconds: 120 * 60, idlePauseSeconds: 30 * 60 }),
});

export function summarizeMachine(machine = {}) {
  return {
    id: machine.id,
    name: machine.name,
    state: machine.state,
    template: machine.template?.id,
    ready: machine.runtime?.ready ?? null,
    hostUnreachable: Boolean(machine.runtime?.hostUnreachable),
    free: machine.free ?? null,
    readyAt: machine.readyAt || null,
    runStartedAt: machine.runStartedAt || null,
    autoSuspendAfterSeconds: machine.autoSuspendAfterSeconds ?? null,
    maxRunMinutes: machine.maxRunMinutes ?? null,
    spec: machine.spec ? { vcpus: machine.spec.vcpus, memMiB: machine.spec.memMiB, persistentDiskGiB: machine.spec.persistentDiskGiB } : null,
    lastErrorCode: machine.lastError?.code || null,
  };
}

/**
 * Decide from GET /v1/usage alone whether creating one more machine is provably free.
 * Anything missing or unexpected is "not proven"; callers must then not provision.
 */
export function assessInstaBoxPlan(usage) {
  const tier = usage?.org?.tier ?? null;
  const unlimited = new Set(Array.isArray(usage?.limits?.unlimited) ? usage.limits.unlimited : []);
  const maxMachines = unlimited.has('maxMachines') ? Infinity : Number(usage?.limits?.maxMachines);
  const machines = Number(usage?.machines);
  const hasFreeSlot = Number.isFinite(machines) && (maxMachines === Infinity || (Number.isFinite(maxMachines) && maxMachines > 0)) && machines < maxMachines;
  const costUSD = usage?.cost && usage.cost.costUSD !== undefined ? Number(usage.cost.costUSD) : null;
  const overageUSD = usage?.cost && usage.cost.overageUSD !== undefined ? Number(usage.cost.overageUSD) : 0;
  const zeroDollar = tier === 'free' && costUSD === 0 && overageUSD === 0;
  let reason = null;
  if (tier !== 'free') reason = tier ? 'plan_not_free' : 'plan_unknown';
  else if (costUSD === null || !Number.isFinite(costUSD)) reason = 'cost_unknown';
  else if (!zeroDollar) reason = 'month_cost_not_zero';
  else if (!hasFreeSlot) reason = 'no_free_machine_slot';
  return {
    tier, machines: Number.isFinite(machines) ? machines : null,
    maxMachines: maxMachines === Infinity ? 'unlimited' : (Number.isFinite(maxMachines) ? maxMachines : null),
    hasFreeSlot, zeroDollar, costUSD,
    creditsUSD: usage?.cost?.creditsUSD ?? null,
    canCreateWithoutSpend: zeroDollar && hasFreeSlot && tier === 'free',
    reason,
  };
}

export class InstaBoxAdapter {
  id = 'instabox';
  kind = 'android-container-vm';
  interactiveAndroid = true;
  persistentStorage = true;
  supportsPause = true;
  supportsBrowserStreaming = true;
  androidVersions = ['14'];
  architecture = 'x86_64';
  googlePlayServices = false;
  // Free plan: a run starts at 120 minutes. Anything longer must be explicitly allowed by a paid-plan operator.
  maxSessionSeconds = INSTABOX_ANDROID_FACTS.freePlan.initialRunSeconds;

  constructor({ apiKey = process.env.INSTABOX_API_KEY, baseUrl = 'https://api.instabox.sh', fetchImpl, sleep = sleepMs, requestTimeoutMs = DEFAULT_TIMEOUT_MS, allowPaidPlan = process.env.INSTABOX_ALLOW_PAID_PLAN === 'true' } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.requestTimeoutMs = requestTimeoutMs;
    this.allowPaidPlan = allowPaidPlan;
  }

  static machineId(id) {
    if (typeof id !== 'string' || !MACHINE_ID.test(id)) {
      throw Object.assign(new Error('A valid InstaBox machine id (m_...) is required.'), { status: 400, code: 'INVALID_MACHINE_ID' });
    }
    return id;
  }

  call(path, { method = 'GET', body, idempotencyKey, timeoutMs = this.requestTimeoutMs, headers = {} } = {}) {
    return request(this.baseUrl + path, {
      apiKey: required(this.apiKey, 'INSTABOX_API_KEY'), method, body, timeoutMs, fetchImpl: this.fetchImpl,
      headers: { ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}), ...headers },
    });
  }

  // ---- read-only calls ----
  async listMachines({ limit = 50, cursor } = {}) {
    const query = new URLSearchParams({ limit: String(Math.min(200, Math.max(1, Number(limit) || 50))) });
    if (cursor) query.set('cursor', String(cursor));
    // Listing is sent with an Idempotency-Key as the integration contract requires; a GET ignores it harmlessly.
    return this.call('/v1/machines?' + query, { idempotencyKey: randomUUID() });
  }
  async listAllMachines({ maxPages = 5 } = {}) {
    const machines = [];
    let cursor;
    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.listMachines({ cursor });
      machines.push(...(result?.machines || []));
      cursor = result?.nextCursor;
      if (!cursor) break;
    }
    return machines;
  }
  async getMachine(id) { return this.call('/v1/machines/' + InstaBoxAdapter.machineId(id)); }
  async get(id) { return this.getMachine(id); }
  async getUsage() { return this.call('/v1/usage'); }
  async listTemplates() { return this.call('/v1/templates'); }
  async assessPlan() { return assessInstaBoxPlan(await this.getUsage()); }

  /** Read-only credential check: GET /v1/machines and GET /v1/usage only. */
  async validateCredentials() {
    const [list, usage] = await Promise.all([this.listMachines({ limit: 20 }), this.getUsage()]);
    return { ok: true, machines: (list?.machines || []).map(summarizeMachine), hasMore: Boolean(list?.nextCursor), plan: assessInstaBoxPlan(usage) };
  }

  /** Maps an InstaBox machine state onto grixdroid_private.provider_nodes.node_state. Never "ready": only the readiness check can say that. */
  static nodeStateFor(machineState) {
    switch (machineState) {
      case 'creating': case 'starting': case 'resuming': case 'running': return 'provisioning';
      case 'suspending': case 'suspended': return 'paused';
      case 'stopping': case 'stopped': return 'stopped';
      case 'error': return 'unhealthy';
      case 'deleting': case 'deleted': return 'disabled';
      default: return 'unknown';
    }
  }

  // ---- operations ----
  async getOperation(operationId, { wait = 0 } = {}) {
    const query = wait ? '?wait=' + Math.min(25, wait) + 's' : '';
    return this.call('/v1/operations/' + encodeURIComponent(required(operationId, 'operationId')) + query, { timeoutMs: (wait + 10) * 1000 });
  }
  async waitForOperation(operationId, { timeoutMs = 180_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      const operation = await this.getOperation(operationId, { wait: Math.max(1, Math.min(25, Math.floor(remaining / 1000))) });
      if (TERMINAL_OPERATION_STATES.has(operation?.state)) {
        if (operation.state === 'failed') {
          const error = new Error(operation.error?.message || 'InstaBox operation failed.');
          error.code = operation.error?.code || 'OPERATION_FAILED';
          error.retryable = Boolean(operation.error?.retryable);
          throw error;
        }
        return operation;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Timed out waiting for InstaBox operation ' + operationId + '.'), { code: 'OPERATION_TIMEOUT', status: 504 });
      }
      await this.sleep(1000);
    }
  }

  // ---- lifecycle (all POSTs require Idempotency-Key) ----
  async create({ deviceId, metadata = {}, allowPaid = false } = {}) {
    required(this.apiKey, 'INSTABOX_API_KEY');
    if (!this.allowPaidPlan && !allowPaid) {
      const plan = await this.assessPlan();
      if (!plan.canCreateWithoutSpend) {
        throw Object.assign(new Error('InstaBox machine not created: zero-cost Free plan with an open machine slot is not proven (' + plan.reason + ').'), {
          status: 409, code: 'INSTABOX_NOT_FREE_SLOT', plan,
        });
      }
    }
    const stable = String(deviceId || randomUUID());
    const name = 'grix-' + stable.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 40);
    const labels = {};
    for (const [key, value] of Object.entries({ app: 'grixdroid', ...metadata })) {
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(key) && value !== undefined && value !== null) labels[key] = String(value).slice(0, 512);
    }
    const operation = await this.call('/v1/machines', {
      method: 'POST', idempotencyKey: 'grix-create-' + stable,
      body: { templateId: INSTABOX_ANDROID_FACTS.template, name, metadata: labels },
    });
    // POST /v1/machines returns an *operation*; the machine id is operation.machineId, not operation.id.
    return { externalId: operation?.machineId, operationId: operation?.id, state: operation?.state === 'succeeded' ? 'running' : 'starting', raw: operation };
  }
  lifecycle(id, action, body = {}) {
    return this.call('/v1/machines/' + InstaBoxAdapter.machineId(id) + '/' + action, { method: 'POST', idempotencyKey: randomUUID(), body });
  }
  start(id) { return this.lifecycle(id, 'start'); }
  pause(id) { return this.lifecycle(id, 'suspend'); }
  resume(id) { return this.lifecycle(id, 'resume'); }
  stop(id) { return this.lifecycle(id, 'stop'); }
  delete(id, confirmName) {
    return this.call('/v1/machines/' + InstaBoxAdapter.machineId(id), {
      method: 'DELETE', idempotencyKey: randomUUID(),
      headers: { 'X-Confirm-Delete': required(confirmName, 'machine confirmation name or id') },
    });
  }

  // ---- exec: not idempotent, so never sent with Idempotency-Key and never retried automatically ----
  exec(id, command, { timeoutSeconds = 60 } = {}) {
    const body = Array.isArray(command) ? { argv: command } : (typeof command === 'string' ? { cmd: command } : { ...command });
    return this.call('/v1/machines/' + InstaBoxAdapter.machineId(id) + '/exec', {
      method: 'POST', body: { ...body, timeoutSeconds }, timeoutMs: (timeoutSeconds + 15) * 1000,
    });
  }

  // ---- desktop ----
  desktop(id, { action = 'status', width, height, timeoutMs = 10_000 } = {}) {
    return this.call('/v1/machines/' + InstaBoxAdapter.machineId(id) + '/desktop', {
      method: 'POST', body: { action, ...(action === 'start' ? { width, height } : {}) }, timeoutMs,
    });
  }
  desktopStatus(id) { return this.desktop(id, { action: 'status', timeoutMs: 10_000 }); }
  desktopStart(id, { width = INSTABOX_ANDROID_FACTS.desktop.width, height = INSTABOX_ANDROID_FACTS.desktop.height } = {}) {
    return this.desktop(id, { action: 'start', width, height, timeoutMs: 35_000 });
  }
  /** Start only when needed, then wait for the provider to report a running desktop before minting a view link. */
  async ensureDesktopRunning(id, { waitMs = 12_000 } = {}) {
    let status = null;
    try {
      status = await this.desktopStatus(id);
    } catch (error) {
      if (error?.status !== 404) throw error; // A not-yet-created desktop is started below.
    }
    if (status?.running === true) return status;

    status = await this.desktopStart(id);
    if (status?.running === true) return status;

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await this.sleep(1000);
      status = await this.desktopStatus(id);
      if (status?.running === true) return status;
    }
    const error = new Error('The Android desktop did not report ready after startup. Retry opening the phone.');
    error.code = 'DESKTOP_NOT_READY';
    error.status = 504;
    throw error;
  }
  /** The returned URL is a bearer credential for the desktop. Hand it to the caller once; never store or log it. */
  async desktopStreamUrl(id, { viewOnly = false, ttlSeconds = 600 } = {}) {
    const ttl = Math.min(86_400, Math.max(60, Math.floor(Number(ttlSeconds) || 600)));
    const link = await this.call('/v1/machines/' + InstaBoxAdapter.machineId(id) + '/desktop/stream', {
      method: 'POST', body: { viewOnly: Boolean(viewOnly), ttlSeconds: ttl },
    });
    return { url: link?.url, expiresAt: link?.expiresAt };
  }
  revokeStreamUrls(id) { return this.call('/v1/machines/' + InstaBoxAdapter.machineId(id) + '/desktop/stream', { method: 'DELETE' }); }
}

/** GratisVPS is an enrolled-host adapter, not a cloud provisioning API. */
export class GratisVpsAgentAdapter {
  id = 'gratisvps';
  kind = 'enrolled-linux-host';
  interactiveAndroid = false;
  persistentStorage = true;
  supportsPause = false;
  maxSessionSeconds = 5 * 60 * 60;

  constructor({ agentUrl = process.env.GRIXDROID_GRATISVPS_AGENT_URL, token = process.env.GRIXDROID_GRATISVPS_AGENT_TOKEN, fetchImpl } = {}) {
    this.agentUrl = (agentUrl || '').replace(/\/+$/, '');
    this.token = token;
    this.fetchImpl = fetchImpl;
  }
  async health() {
    required(this.agentUrl, 'GRIXDROID_GRATISVPS_AGENT_URL');
    return request(this.agentUrl + '/api/v1/health', { token: required(this.token, 'GRIXDROID_GRATISVPS_AGENT_TOKEN'), fetchImpl: this.fetchImpl });
  }
  async listDevices() {
    required(this.agentUrl, 'GRIXDROID_GRATISVPS_AGENT_URL');
    return request(this.agentUrl + '/api/v1/devices', { token: required(this.token, 'GRIXDROID_GRATISVPS_AGENT_TOKEN'), fetchImpl: this.fetchImpl });
  }
}

export class GitHubEmulyAdapter {
  id = 'github-emuly';
  kind = 'ephemeral-ci';
  interactiveAndroid = false;
  persistentStorage = false;
  supportsPause = false;
  maxSessionSeconds = 6 * 60 * 60;

  constructor({ token = process.env.GITHUB_TOKEN, owner = process.env.GITHUB_OWNER, repo = process.env.GITHUB_REPO, workflow = process.env.GITHUB_EMULY_WORKFLOW || 'emuly.yml', ref = process.env.GITHUB_REF || 'main', fetchImpl } = {}) {
    this.token = token; this.owner = owner; this.repo = repo; this.workflow = workflow; this.ref = ref; this.fetchImpl = fetchImpl;
  }
  async dispatch({ deviceId, inputs = {} }) {
    required(this.token, 'GITHUB_TOKEN'); required(this.owner, 'GITHUB_OWNER'); required(this.repo, 'GITHUB_REPO');
    return request('https://api.github.com/repos/' + this.owner + '/' + this.repo + '/actions/workflows/' + encodeURIComponent(this.workflow) + '/dispatches', {
      token: this.token, method: 'POST', fetchImpl: this.fetchImpl,
      headers: { accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      body: { ref: this.ref, inputs: { grix_device_id: String(deviceId || ''), ...inputs } },
    });
  }
}

/** Nredroid runs on a separately enrolled Linux host; this adapter never provisions cloud compute. */
export class NredroidAgentAdapter {
  id = 'nredroid';
  kind = 'nredroid-container-host';
  interactiveAndroid = true;
  persistentStorage = true;
  supportsPause = true;
  supportsBrowserStreaming = false;
  maxSessionSeconds = 5 * 60 * 60;
  androidVersions = ['14', '15', '16', '17'];

  constructor({ agentUrl = process.env.GRIXDROID_NREDROID_AGENT_URL, token = process.env.GRIXDROID_NREDROID_AGENT_TOKEN, fetchImpl } = {}) {
    this.agentUrl = (agentUrl || '').replace(/\/+$/, '');
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  call(path, options = {}) {
    required(this.agentUrl, 'GRIXDROID_NREDROID_AGENT_URL');
    return request(this.agentUrl + path, {
      token: required(this.token, 'GRIXDROID_NREDROID_AGENT_TOKEN'),
      fetchImpl: this.fetchImpl,
      timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      method: options.method || 'GET',
      ...(options.body === undefined ? {} : { body: options.body }),
    });
  }

  async health() { return this.call('/api/v1/health', { timeoutMs: 10000 }); }
  async listDevices() { return this.call('/api/v1/devices'); }
  async create({ deviceId, metadata = {} } = {}) {
    const result = await this.call('/api/v1/devices', {
      method: 'POST',
      body: { deviceId: String(deviceId || randomUUID()), androidVersion: String(metadata.androidVersion || '14') },
      timeoutMs: 120000,
    });
    return { externalId: result.id, state: result.state || 'starting', raw: result };
  }
  async getMachine(id) { return this.call('/api/v1/devices/' + encodeURIComponent(id)); }
  async verify(id) { return this.call('/api/v1/devices/' + encodeURIComponent(id) + '/verify', { method: 'POST', body: {}, timeoutMs: 60000 }); }
  async start(id) { return this.call('/api/v1/devices/' + encodeURIComponent(id) + '/start', { method: 'POST', body: {} }); }
  async pause(id) { return this.call('/api/v1/devices/' + encodeURIComponent(id) + '/pause', { method: 'POST', body: {} }); }
  async resume(id) { return this.call('/api/v1/devices/' + encodeURIComponent(id) + '/resume', { method: 'POST', body: {} }); }
  async stop(id) { return this.call('/api/v1/devices/' + encodeURIComponent(id) + '/stop', { method: 'POST', body: {} }); }
  async delete(id) { return this.call('/api/v1/devices/' + encodeURIComponent(id) + '/delete', { method: 'DELETE' }); }

  static nodeStateFor(state) {
    if (state === 'running') return 'provisioning';
    if (state === 'paused') return 'paused';
    if (state === 'exited' || state === 'stopped') return 'stopped';
    if (state === 'dead') return 'unhealthy';
    return 'unknown';
  }
}

export function createProviderAdapters(options = {}) {
  return [
    new FreestyleAdapter(options.freestyle),
    new InstaBoxAdapter(options.instabox),
    new GratisVpsAgentAdapter(options.gratisvps),
    new GitHubEmulyAdapter(options.emuly),
    new NredroidAgentAdapter(options.nredroid),
  ];
}
