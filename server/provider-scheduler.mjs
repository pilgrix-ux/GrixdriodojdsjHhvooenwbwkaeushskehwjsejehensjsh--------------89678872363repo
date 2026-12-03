export const DEFAULT_POOL_CONFIG = Object.freeze({
  registeredDeviceTarget: 1000,
  defaultSessionSeconds: 5 * 60 * 60,
  storagePolicy: 'persistent',
  strategy: 'balanced',
});

const finite = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;

export function providerCanServe(provider, request, now = Date.now()) {
  if (!provider.enabled || provider.health !== 'healthy') return { ok: false, reason: 'provider_unhealthy' };
  if (!provider.interactiveAndroid) return { ok: false, reason: 'not_interactive_android' };
  if (request.requiresBrowserStreaming && provider.supportsBrowserStreaming === false) return { ok: false, reason: 'browser_streaming_unavailable' };
  if (request.storagePolicy === 'persistent' && !provider.persistentStorage) return { ok: false, reason: 'persistent_storage_unavailable' };
  if (request.sessionSeconds > finite(provider.maxSessionSeconds)) return { ok: false, reason: 'session_exceeds_provider_limit' };
  if (finite(provider.running) >= finite(provider.maxConcurrent)) return { ok: false, reason: 'provider_concurrency_limit' };
  if (finite(provider.remainingVcpuHours) <= 0 || finite(provider.remainingMemoryGibHours) <= 0) return { ok: false, reason: 'monthly_compute_quota_exhausted' };
  if (provider.cooldownUntil && Date.parse(provider.cooldownUntil) > now) return { ok: false, reason: 'provider_cooldown' };
  if (request.androidVersion && provider.androidVersions?.length && !provider.androidVersions.includes(request.androidVersion)) return { ok: false, reason: 'android_version_unsupported' };
  return { ok: true };
}

export function scoreProvider(provider) {
  const runningRatio = finite(provider.running) / Math.max(1, finite(provider.maxConcurrent, 1));
  const cpuRatio = finite(provider.remainingVcpuHours) / Math.max(1, finite(provider.monthlyVcpuHours, 1));
  const memoryRatio = finite(provider.remainingMemoryGibHours) / Math.max(1, finite(provider.monthlyMemoryGibHours, 1));
  const quotaRemaining = Math.min(cpuRatio, memoryRatio);
  const priorityPenalty = finite(provider.priorityPenalty);
  return runningRatio * 0.55 + (1 - Math.max(0, Math.min(1, quotaRemaining))) * 0.4 + priorityPenalty * 0.05;
}

export function chooseProvider(providers, request, now = Date.now()) {
  const candidates = providers
    .map((provider) => ({ provider, eligibility: providerCanServe(provider, request, now) }))
    .filter((item) => item.eligibility.ok)
    .sort((a, b) => scoreProvider(a.provider) - scoreProvider(b.provider));
  if (!candidates.length) {
    return { provider: null, reason: 'no_eligible_provider', rejected: providers.map((p) => ({ id: p.id, reason: providerCanServe(p, request, now).reason })) };
  }
  return { provider: candidates[0].provider, reason: 'balanced_capacity' };
}

export function reserveQuota(provider, request) {
  const hours = Math.max(0, finite(request.sessionSeconds)) / 3600;
  const vcpuHours = hours * finite(provider.vcpusPerDevice);
  const memoryGibHours = hours * finite(provider.memoryGibPerDevice);
  if (vcpuHours > finite(provider.remainingVcpuHours) || memoryGibHours > finite(provider.remainingMemoryGibHours)) {
    throw new Error('Provider monthly compute quota cannot cover this session.');
  }
  return { vcpuHours, memoryGibHours, reservedAt: new Date().toISOString() };
}

export function makeSessionRequest(input = {}) {
  const sessionSeconds = Math.min(5 * 60 * 60, Math.max(60, finite(input.sessionSeconds, DEFAULT_POOL_CONFIG.defaultSessionSeconds)));
  return {
    androidVersion: input.androidVersion || '14',
    sessionSeconds,
    storagePolicy: input.storagePolicy || DEFAULT_POOL_CONFIG.storagePolicy,
    deviceModel: input.deviceModel || 'generic_x86_64',
    ownerId: input.ownerId || null,
    requestId: input.requestId || null,
    requiresBrowserStreaming: input.requiresBrowserStreaming !== false,
  };
}
