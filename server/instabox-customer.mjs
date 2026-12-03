import { createHash, randomUUID } from 'node:crypto';
import { assessInstaBoxPlan, INSTABOX_ANDROID_FACTS } from './provider-adapters.mjs';

/**
 * Customer-scoped InstaBox routes (/v1/customer/instabox/*).
 *
 * The caller is the Vercel proxy, which authenticates with the service token and states the owner in a
 * trusted header after validating the user's Supabase access token. Every route that touches a machine first
 * proves that the registry node's capabilities.ownerId equals that owner; anything else answers 404 so the
 * existence of other users' machines is not revealed. The provider account's global machine list is never exposed.
 */
export const OWNER_HEADER = 'x-grix-owner-id';
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MACHINE_ID = '(m_[a-z2-7]{26})';
const CHECK_NAMES = ['machineRunning', 'bootCompleted', 'adbHealthy', 'storageMounted', 'streamingHealthy'];
const LIFECYCLE = new Set(['start', 'pause', 'resume', 'stop']);
const LIVE_STATES = new Set(['ready', 'busy']);

export function ownerFromRequest(request) {
  const value = request.headers[OWNER_HEADER];
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw Object.assign(new Error('A validated account is required.'), { status: 401, code: 'OWNER_REQUIRED' });
  }
  return value.toLowerCase();
}

export function ownsNode(node, ownerId) {
  const stored = node?.capabilities?.ownerId;
  return typeof stored === 'string' && stored.toLowerCase() === ownerId;
}

function actionsFor(state) {
  switch (state) {
    case 'provisioning': return ['verify', 'reconcile', 'stop'];
    case 'ready': case 'busy': return ['open', 'pause', 'stop', 'reconcile'];
    case 'paused': return ['resume', 'stop', 'reconcile'];
    case 'stopped': case 'unknown': case 'cooldown': case 'unhealthy': return ['start', 'reconcile'];
    default: return [];
  }
}

/** Customer-safe view of a registry node: no owner id, no raw provider data, no stream links. */
export function sanitizeDevice(node) {
  const state = node.node_state;
  const failure = String(node.resource_snapshot?.failure || '');
  return {
    id: node.external_id,
    name: node.label || 'GRIXDroid InstaBox Android',
    state,
    verified: LIVE_STATES.has(state),
    sessionExpiresAt: node.session_expires_at || null,
    verifiedAt: node.capabilities?.verifiedAt || null,
    lastSeenAt: node.last_seen_at || null,
    failedChecks: CHECK_NAMES.filter((name) => failure.includes(name)),
    actions: actionsFor(state),
    platform: {
      android: INSTABOX_ANDROID_FACTS.androidVersion,
      architecture: INSTABOX_ANDROID_FACTS.architecture,
      googlePlayServices: INSTABOX_ANDROID_FACTS.googlePlayServices,
      rendering: INSTABOX_ANDROID_FACTS.rendering,
    },
  };
}

function customerPlan(usage, ownedCount, maxPerOwner) {
  const plan = assessInstaBoxPlan(usage);
  const ownerSlotFree = ownedCount < maxPerOwner;
  return {
    tier: plan.tier,
    zeroDollar: plan.zeroDollar,
    hasFreeSlot: plan.hasFreeSlot,
    ownerSlotFree,
    canCreate: plan.canCreateWithoutSpend && ownerSlotFree,
    reason: plan.reason || (ownerSlotFree ? null : 'device_limit_reached'),
  };
}

export function createCustomerRoutes({ pool, instabox, readJson, send, intIn, allowPaidPlan = false }) {
  const maxPerOwner = allowPaidPlan ? 3 : 1;
  // One replica: serialise creates per owner so two quick clicks cannot both pass the device-limit check.
  const creating = new Set();

  async function ownedNodes(ownerId) {
    const nodes = await pool.registry.listProviders();
    return nodes.filter((node) => node.provider_id === 'instabox' && ownsNode(node, ownerId));
  }

  async function ownedNode(ownerId, machineId) {
    const node = (await ownedNodes(ownerId)).find((candidate) => candidate.external_id === machineId);
    if (!node) throw Object.assign(new Error('Device not found.'), { status: 404, code: 'DEVICE_NOT_FOUND' });
    if (node.node_state === 'disabled') throw Object.assign(new Error('This device is disabled.'), { status: 403, code: 'DEVICE_DISABLED' });
    return node;
  }

  // The Free InstaBox Android image uses CPU software graphics. Reduce the physical
  // pixel workload to at most 540x960 while scaling density by the same factor so
  // controls retain approximately the same dp size. This is reversible with wm size reset.
  async function optimizeAndroidDisplay(machineId) {
    try {
      const listed = await instabox.exec(machineId, ['adb', 'devices'], { timeoutSeconds: 10 });
      if (listed?.exitCode !== 0 || listed?.timedOut) return false;
      const online = String(listed.stdout || '').split(String.fromCharCode(10)).slice(1)
        .map((line) => line.trim().split(/\s+/))
        .filter((parts) => parts.length >= 2 && parts[1] === 'device' && /^[A-Za-z0-9._:-]{1,64}$/.test(parts[0]));
      const serial = online.find((parts) => parts[0] === 'emulator-5554')?.[0] || online[0]?.[0];
      if (!serial) return false;

      const [size, density] = await Promise.all([
        instabox.exec(machineId, ['adb', '-s', serial, 'shell', 'wm', 'size'], { timeoutSeconds: 10 }),
        instabox.exec(machineId, ['adb', '-s', serial, 'shell', 'wm', 'density'], { timeoutSeconds: 10 }),
      ]);
      if (size?.exitCode !== 0 || density?.exitCode !== 0 || size?.timedOut || density?.timedOut) return false;
      const physicalSize = String(size.stdout || '').match(/Physical size:\s*(\d+)x(\d+)/);
      const physicalDensity = String(density.stdout || '').match(/Physical density:\s*(\d+)/);
      if (!physicalSize) return false;
      const nativeWidth = Number(physicalSize[1]);
      const nativeHeight = Number(physicalSize[2]);
      const nativeDensity = Number(physicalDensity?.[1] || 320);
      if (!(nativeWidth > 0 && nativeHeight > 0 && nativeDensity > 0)) return false;
      const scale = Math.min(1, 540 / nativeWidth, 960 / nativeHeight);
      const even = (value) => Math.max(2, Math.round(value / 2) * 2);
      const width = even(nativeWidth * scale);
      const height = even(nativeHeight * scale);
      const targetDensity = Math.max(120, Math.round(nativeDensity * scale));
      const currentSize = String(size.stdout || '').match(/Override size:\s*(\d+)x(\d+)/);
      const currentDensity = String(density.stdout || '').match(/Override density:\s*(\d+)/);

      if (!currentSize || Number(currentSize[1]) !== width || Number(currentSize[2]) !== height) {
        const changed = await instabox.exec(machineId, ['adb', '-s', serial, 'shell', 'wm', 'size', width + 'x' + height], { timeoutSeconds: 10 });
        if (changed?.exitCode !== 0 || changed?.timedOut) return false;
      }
      if (!currentDensity || Number(currentDensity[1]) !== targetDensity) {
        const changed = await instabox.exec(machineId, ['adb', '-s', serial, 'shell', 'wm', 'density', String(targetDensity)], { timeoutSeconds: 10 });
        if (changed?.exitCode !== 0 || changed?.timedOut) return false;
      }
      return true;
    } catch {
      // Keep the live-screen path available even if optional display scaling is unsupported.
      return false;
    }
  }

  return async function handleCustomer(request, url, response) {
    const path = url.pathname;
    if (!path.startsWith('/v1/customer/instabox/')) return false;
    if (!instabox) return false;
    const ownerId = ownerFromRequest(request);
    const route = path.slice('/v1/customer/instabox'.length);

    if (request.method === 'GET' && route === '/usage') {
      const owned = await ownedNodes(ownerId);
      send(response, 200, { plan: customerPlan(await instabox.getUsage(), owned.length, maxPerOwner), facts: INSTABOX_ANDROID_FACTS });
      return true;
    }
    if (request.method === 'GET' && route === '/devices') {
      send(response, 200, { devices: (await ownedNodes(ownerId)).map(sanitizeDevice) });
      return true;
    }
    if (request.method === 'POST' && route === '/devices') {
      const input = await readJson(request);
      if (creating.has(ownerId)) throw Object.assign(new Error('A device is already being created.'), { status: 409, code: 'CREATE_IN_PROGRESS' });
      creating.add(ownerId);
      try {
        const owned = await ownedNodes(ownerId);
        if (owned.length >= maxPerOwner) {
          throw Object.assign(new Error('This account already has its InstaBox Android device.'), { status: 409, code: 'DEVICE_LIMIT_REACHED' });
        }
        // The owner is bound to the node here, from the trusted header only; a body ownerId or providerId is ignored.
        const clientKey = typeof input.requestId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(input.requestId) ? input.requestId : randomUUID().slice(0, 18);
        const requestId = createHash('sha256').update(ownerId).digest('hex').slice(0, 8) + '-' + clientKey;
        const result = await pool.provision({
          requestId, ownerId, providerId: 'instabox', androidVersion: '14', sessionSeconds: instabox.maxSessionSeconds,
        });
        send(response, 202, { device: sanitizeDevice(result.registryNode), note: 'Starting. The phone appears as ready only after verification passes.' });
        return true;
      } finally {
        creating.delete(ownerId);
      }
    }

    const match = route.match(new RegExp('^/devices/' + MACHINE_ID + '/([a-z]+)$'));
    if (!match) return false;
    const [, machineId, action] = match;
    const node = await ownedNode(ownerId, machineId);

    if (request.method === 'POST' && LIFECYCLE.has(action)) {
      await pool.lifecycle('instabox', machineId, action);
      send(response, 200, { device: sanitizeDevice(await ownedNode(ownerId, machineId)) });
      return true;
    }
    if (request.method === 'POST' && action === 'reconcile') {
      const result = await pool.reconcile('instabox', machineId);
      send(response, 200, { changed: result.changed, device: sanitizeDevice(result.registryNode) });
      return true;
    }
    if (request.method === 'POST' && action === 'verify') {
      const input = await readJson(request);
      const result = await pool.verify('instabox', machineId, { timeoutMs: intIn(input.timeoutMs, 1000, 180_000, 150_000), failOpen: input.failOpen === true });
      send(response, 200, {
        ready: result.ready,
        failedChecks: result.ready ? [] : (result.failed || []).filter((name) => CHECK_NAMES.includes(name)),
        device: sanitizeDevice(result.registryNode),
      });
      return true;
    }
    if (action === 'stream' && (request.method === 'POST' || request.method === 'DELETE')) {
      if (!LIVE_STATES.has(node.node_state)) {
        throw Object.assign(new Error('The phone is not verified and running; no stream link was created.'), { status: 409, code: 'DEVICE_NOT_READY' });
      }
      if (request.method === 'DELETE') {
        await instabox.revokeStreamUrls(machineId);
        send(response, 200, { revoked: true });
        return true;
      }
      const input = await readJson(request);
      // Reduce Android's CPU-rendered pixel workload, then ensure the desktop is fully
      // running before requesting a view link. Both operations preserve the existing machine/data.
      await optimizeAndroidDisplay(machineId);
      await instabox.ensureDesktopRunning(machineId);
      // Returned once, to this owner only. Never stored or logged; the caller must treat it as a bearer credential.
      const link = await instabox.desktopStreamUrl(machineId, { viewOnly: input.viewOnly === true, ttlSeconds: intIn(input.ttlSeconds, 60, 600, 600) });
      send(response, 200, { url: link.url, expiresAt: link.expiresAt });
      return true;
    }
    return false;
  };
}
