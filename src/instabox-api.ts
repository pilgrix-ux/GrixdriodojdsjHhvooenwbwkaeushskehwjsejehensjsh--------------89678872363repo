// Same-origin client for the InstaBox Android section. It only ever talks to /api/instabox/...;
// the Railway provider, its service token and the owner check all live behind that Vercel Function.

export type InstaBoxDevice = {
  id: string;
  name: string;
  state: string;
  verified: boolean;
  sessionExpiresAt: string | null;
  verifiedAt: string | null;
  lastSeenAt: string | null;
  failedChecks: string[];
  actions: string[];
  platform: { android: string; architecture: string; googlePlayServices: boolean; rendering: string };
};

export type InstaBoxPlan = {
  tier: string | null;
  zeroDollar: boolean;
  hasFreeSlot: boolean;
  ownerSlotFree: boolean;
  canCreate: boolean;
  reason: string | null;
};

export type InstaBoxAppCompatibility = {
  native: string;
  note: string;
  webUrl: string;
  webLabel: string;
};

export type InstaBoxFacts = {
  androidVersion: string;
  architecture: string;
  googlePlayServices: boolean;
  playProtectCertification: string;
  rendering: string;
  compatibilityNote: string;
  appCompatibility: {
    whatsapp: InstaBoxAppCompatibility;
    tiktok: InstaBoxAppCompatibility;
    youtube: InstaBoxAppCompatibility;
  };
  freePlan: { initialRunSeconds: number; idlePauseSeconds: number };
};

export type InstaBoxStream = { url: string; expiresAt: string | null };
export type InstaBoxLifecycle = 'start' | 'pause' | 'resume' | 'stop' | 'reconcile';

export class InstaBoxApiError extends Error {
  status: number;
  code: string;
  retryAfterSeconds?: number;
  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'InstaBoxApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type InstaBoxClientOptions = {
  getToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
};

export function createInstaBoxClient({ getToken, fetchImpl, baseUrl = '/api/instabox' }: InstaBoxClientOptions) {
  async function request<T>(path: string, method: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    const token = await getToken();
    const headers: Record<string, string> = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await (fetchImpl || fetch)(baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new InstaBoxApiError(0, 'network', 'Could not reach GRIXDroid. Check your connection and try again.');
    }
    let payload: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(await response.text());
      payload = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      payload = null;
    }
    if (!response.ok || !payload) {
      const code = typeof payload?.code === 'string' ? payload.code : 'invalid_response';
      const message = typeof payload?.error === 'string'
        ? payload.error
        : 'InstaBox response was unavailable or invalid (HTTP ' + response.status + '). Try again.';
      throw new InstaBoxApiError(
        response.status,
        code,
        message,
        typeof payload?.retryAfterSeconds === 'number' ? payload.retryAfterSeconds : undefined,
      );
    }
    return payload as T;
  }

  const devicePath = (id: string, action: string) => '/devices/' + encodeURIComponent(id) + '/' + action;

  return {
    usage: () => request<{ plan: InstaBoxPlan; facts: InstaBoxFacts }>('/usage', 'GET', undefined, 25_000),
    listDevices: () => request<{ devices: InstaBoxDevice[] }>('/devices', 'GET', undefined, 25_000),
    createDevice: (requestId: string) => request<{ device: InstaBoxDevice; note?: string }>('/devices', 'POST', { requestId }, 60_000),
    lifecycle: (id: string, action: InstaBoxLifecycle) => request<{ device: InstaBoxDevice }>(devicePath(id, action), 'POST', {}, 60_000),
    launchWebApp: (id: string, appId: string) => request<{ appId: string; label: string; mode: 'web'; opened: boolean }>(devicePath(id, 'launch'), 'POST', { appId }, 35_000),
    input: (id: string, command: { type: 'tap'; x: number; y: number } | { type: 'swipe'; x: number; y: number; endX: number; endY: number; durationMs: number }) => request<{ sent: boolean; type: string }>(devicePath(id, 'input'), 'POST', command, 12_000),
    verify: (id: string) => request<{ ready: boolean; failedChecks: string[]; device: InstaBoxDevice }>(devicePath(id, 'verify'), 'POST', {}, 65_000),
    stream: (id: string) => request<InstaBoxStream>(devicePath(id, 'stream'), 'POST', { viewOnly: false }, 55_000),
    revokeStream: (id: string) => request<{ revoked: boolean }>(devicePath(id, 'stream'), 'DELETE', undefined, 25_000),
  };
}

export type InstaBoxClient = ReturnType<typeof createInstaBoxClient>;

/** Only an https link may be put into the iframe. */
export function safeStreamUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

export function secondsUntil(expiresAt: string | null, now = Date.now()): number | null {
  if (!expiresAt) return null;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

export function formatCountdown(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes + ':' + String(rest).padStart(2, '0');
}

export function stateLabel(device: Pick<InstaBoxDevice, 'state' | 'verified'>): string {
  if (device.verified) return 'Verified and running';
  switch (device.state) {
    case 'provisioning': return 'Starting, not verified yet';
    case 'paused': return 'Paused';
    case 'stopped': return 'Stopped';
    case 'unhealthy': return 'Needs attention';
    case 'disabled': return 'Disabled';
    default: return 'Unknown, sync status';
  }
}

const CHECK_LABELS: Record<string, string> = {
  machineRunning: 'machine running',
  bootCompleted: 'Android boot',
  adbHealthy: 'ADB connection',
  storageMounted: 'persistent storage',
  streamingHealthy: 'live screen',
};

export function failedCheckLabels(checks: string[]): string[] {
  return checks.map((name) => CHECK_LABELS[name]).filter((label): label is string => Boolean(label));
}

const REASONS: Record<string, string> = {
  plan_not_free: 'Creation is off: the InstaBox account is not on the Free plan.',
  plan_unknown: 'Creation is off: the InstaBox plan could not be confirmed.',
  cost_unknown: 'Creation is off: usage cost could not be confirmed as $0.',
  month_cost_not_zero: 'Creation is off: this month already has a non-zero cost.',
  no_free_machine_slot: 'Creation is off: the Free plan machine slot is already in use.',
  device_limit_reached: 'You already have your InstaBox Android phone.',
};

export function creationNote(plan: InstaBoxPlan | null): string {
  if (!plan) return 'Checking the plan before offering a new phone.';
  if (plan.canCreate) return 'Free plan confirmed at $0 with a free machine slot.';
  return REASONS[plan.reason || ''] || 'Creation is off: a free machine slot at $0 could not be confirmed.';
}
