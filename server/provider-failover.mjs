const DEFAULT_PRIORITY = Object.freeze({
  cuttlefish: 10,
  nredroid: 15,
  emuly: 20,
  'android-emulator': 30,
  redroid: 40,
  physical: 50,
});

const asSet = (value) => new Set(Array.isArray(value) ? value : []);

function providerIsUsable(provider, { now, minimumRemainingMs, requiredCapabilities }) {
  if (!provider || provider.status !== 'online') return false;
  if (provider.draining === true || provider.maintenance === true) return false;
  if (!Number.isFinite(provider.capacity) || !Number.isFinite(provider.activeSessions)) return false;
  if (provider.activeSessions >= provider.capacity) return false;

  const heartbeatAt = Date.parse(provider.lastHeartbeatAt || '');
  if (!Number.isFinite(heartbeatAt) || now - heartbeatAt > 90_000) return false;

  if (provider.quotaResetAt && Date.parse(provider.quotaResetAt) <= now &&
      provider.quotaRemainingMs == null) return false;

  if (provider.quotaRemainingMs != null &&
      (!Number.isFinite(provider.quotaRemainingMs) || provider.quotaRemainingMs < minimumRemainingMs)) {
    return false;
  }

  const capabilities = asSet(provider.capabilities);
  for (const capability of requiredCapabilities) {
    if (!capabilities.has(capability)) return false;
  }
  return true;
}

/**
 * Select a healthy Android runtime provider.
 * This chooses a destination only; it does not migrate Android userdata or
 * create infrastructure. Each provider must be independently enrolled.
 *
 * Nredroid must explicitly advertise browser-stream (and any requested
 * input/audio capabilities) before it can serve a browser session. Its
 * upstream project documents WebRTC streaming as planned, not shipped.
 */
export function selectAndroidProvider({
  providers = [],
  currentProviderId = null,
  requiredCapabilities = [],
  now = Date.now(),
  minimumRemainingMs = 5 * 60_000,
} = {}) {
  const eligible = providers.filter((provider) =>
    providerIsUsable(provider, { now, minimumRemainingMs, requiredCapabilities }),
  );

  const current = eligible.find((provider) => provider.id === currentProviderId);
  if (current) {
    return { provider: current, reason: 'current-provider-healthy', dataContinuity: 'same-provider-volume' };
  }

  eligible.sort((a, b) => {
    const priorityA = Number.isFinite(a.priority) ? a.priority : (DEFAULT_PRIORITY[a.type] ?? 100);
    const priorityB = Number.isFinite(b.priority) ? b.priority : (DEFAULT_PRIORITY[b.type] ?? 100);
    if (priorityA !== priorityB) return priorityA - priorityB;
    return (a.activeSessions / a.capacity) - (b.activeSessions / b.capacity);
  });

  const selected = eligible[0];
  if (!selected) {
    return { provider: null, reason: 'no-healthy-provider-with-capacity', dataContinuity: 'not-applicable' };
  }

  const previous = providers.find((provider) => provider.id === currentProviderId) || null;
  const sameRuntime = previous && previous.runtimeFamily === selected.runtimeFamily;
  const sharedVolume = previous && previous.persistentVolumeId &&
    previous.persistentVolumeId === selected.persistentVolumeId;

  return {
    provider: selected,
    reason: previous ? 'current-provider-unavailable-or-quota-exhausted' : 'best-eligible-provider',
    dataContinuity: sharedVolume
      ? 'shared-persistent-volume'
      : sameRuntime
        ? 'runtime-compatible-volume-required'
        : 'reinstall-and-restore-supported-data-only',
  };
}

export function getProviderQuotaState(provider, now = Date.now()) {
  if (!provider) return 'unknown';
  if (provider.quotaRemainingMs == null) return 'unmetered-or-unreported';
  if (provider.quotaRemainingMs <= 0) return 'exhausted';
  if (provider.quotaResetAt && Date.parse(provider.quotaResetAt) > now) return 'available-until-reset';
  return 'available';
}
