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

const WEB_APPS = Object.freeze({
  whatsapp: { url: 'https://web.whatsapp.com/', label: 'WhatsApp Web' },
  tiktok: { url: 'https://www.tiktok.com/', label: 'TikTok' },
  youtube: { url: 'https://m.youtube.com/', label: 'YouTube' },
  instagram: { url: 'https://www.instagram.com/', label: 'Instagram' },
  facebook: { url: 'https://m.facebook.com/', label: 'Facebook' },
  gmail: { url: 'https://mail.google.com/', label: 'Gmail' },
  x: { url: 'https://x.com/', label: 'X' },
});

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

  // CPU software graphics are the main source of Android UI lag. Keep the same
  // logical layout, but render 540x960 instead of 720x1280 (about 44% fewer pixels).
  // This setting is reversible with: adb shell wm size reset && adb shell wm density reset.
  async function optimizeAndroidDisplay(machineId) {
    const command =
      'serial="$(adb devices | awk \'NR>1 && $2=="device" && $1=="emulator-5554" {print $1; exit}\')"; ' +
      '[ -n "$serial" ] || serial="$(adb devices | awk \'NR>1 && $2=="device" {print $1; exit}\')"; ' +
      '[ -n "$serial" ] || exit 0; ' +
      // Software rendering is the bottleneck on this Redroid template, so use a lighter
      // 480x854 logical display and slightly lower density. This is reversible with wm reset.
      'adb -s "$serial" shell wm size 480x854 && adb -s "$serial" shell wm density 200';
    try {
      const result = await instabox.exec(machineId, command, { timeoutSeconds: 5 });
      return result?.exitCode === 0 && !result?.timedOut;
    } catch {
      // Scaling is an optimization, not a requirement for opening the phone.
      return false;
    }
  }

  // Put the actual Android display on the desktop surface, rather than leaving the
  // viewer on the Linux host with a Chromium window. scrcpy mirrors Redroid over ADB.
  async function ensureAndroidScreenWindow(machineId) {
    const command = [
      'set -eu',
      'if ! command -v scrcpy >/dev/null 2>&1 || ! command -v xdotool >/dev/null 2>&1; then',
      '  if [ "$(id -u)" -eq 0 ]; then',
      '    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq scrcpy xdotool',
      '  elif command -v sudo >/dev/null 2>&1; then',
      '    sudo -n apt-get update -qq && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq scrcpy xdotool',
      '  else',
      '    echo "SCRCPY_INSTALL_PERMISSION_DENIED" >&2; exit 70',
      '  fi',
      'fi',
      'serial="$(adb devices | awk \'NR>1 && $2=="device" && $1=="emulator-5554" {print $1; exit}\')"',
      'if [ -z "$serial" ]; then serial="$(adb devices | awk \'NR>1 && $2=="device" {print $1; exit}\')"; fi',
      'if [ -z "$serial" ]; then adb connect 127.0.0.1:5555 >/dev/null 2>&1 || true; sleep 1; serial="$(adb devices | awk \'NR>1 && $2=="device" {print $1; exit}\')"; fi',
      '[ -n "$serial" ] || { echo "ANDROID_ADB_DEVICE_NOT_FOUND" >&2; exit 71; }',
      // Aurora Store is an x86_64-compatible Play catalogue that works without Google Play Services.
      // The APK is the current F-Droid-signed release (version 4.8.4, build 76).
      'if ! adb -s "$serial" shell pm path com.aurora.store 2>/dev/null | grep -q "package:"; then',
      '  rm -f /tmp/grix-aurora-store.apk',
      '  for base in https://f-droid.org/repo https://cloudflare.f-droid.org/repo; do',
      '    curl -fsSL --connect-timeout 5 --max-time 25 "$base/com.aurora.store_76.apk" -o /tmp/grix-aurora-store.apk && [ "$(wc -c < /tmp/grix-aurora-store.apk)" -gt 5000000 ] && break || rm -f /tmp/grix-aurora-store.apk',
      '  done',
      '  if [ -s /tmp/grix-aurora-store.apk ]; then',
      '    adb -s "$serial" install -r /tmp/grix-aurora-store.apk > /tmp/grix-aurora-install.log 2>&1 || true',
      '  fi',
      'fi',
      'aurora_installed=0; adb -s "$serial" shell pm path com.aurora.store 2>/dev/null | grep -q "package:" && aurora_installed=1 || true',
      'chrome_installed=0; adb -s "$serial" shell pm path com.android.chrome 2>/dev/null | grep -q "package:" && chrome_installed=1 || true',
      // Prefer the real Android home screen. If Chrome is absent, show its Play listing
      // in Aurora and fall back to Aurora's launcher activity if market:// is not handled.
      'if [ "$chrome_installed" -eq 1 ]; then',
      '  adb -s "$serial" shell am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null 2>&1 || true',
      'elif [ "$aurora_installed" -eq 1 ]; then',
      '  adb -s "$serial" shell am start -a android.intent.action.VIEW -d "market://details?id=com.android.chrome" >/dev/null 2>&1 || adb -s "$serial" shell monkey -p com.aurora.store -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true',
      'else',
      '  echo "AURORA_INSTALL_FAILED" >&2',
      '  cat /tmp/grix-aurora-install.log >&2 2>/dev/null || true',
      '  adb -s "$serial" shell am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null 2>&1 || true',
      'fi',
      // Use the X11 display that InstaBox actually started for its Computer/desktop stream.
      'display=""',
      'for socket in /tmp/.X11-unix/X*; do [ -S "$socket" ] && display="${socket##*/X}" && break; done',
      '[ -n "$display" ] || { echo "INSTABOX_DESKTOP_DISPLAY_NOT_FOUND" >&2; exit 73; }',
      'export DISPLAY=:"$display"',
      'mkdir -p "$HOME/.grixdroid"',
      'pkill -x scrcpy >/dev/null 2>&1 || true',
      // Lower capture size, frame rate and bitrate to reduce CPU encode/network load on the
      // software-rendered cloud phone. scrcpy preserves the phone aspect ratio automatically.
      // Prefer text injection for normal typing and disable host-key auto-repeat while a key is held.
      'nohup scrcpy --serial "$serial" --no-audio --stay-awake --max-size=720 --max-fps=24 --video-bit-rate=2M --prefer-text --no-key-repeat --fullscreen --always-on-top --window-title="GRIXDroid Android" > "$HOME/.grixdroid/scrcpy.log" 2>&1 </dev/null &',
      'for i in $(seq 1 12); do if xdotool search --onlyvisible --name "GRIXDroid Android" >/dev/null 2>&1; then exit 0; fi; sleep 1; done',
      'cat "$HOME/.grixdroid/scrcpy.log" >&2 || true',
      'echo "ANDROID_SCREEN_WINDOW_NOT_VISIBLE" >&2; exit 72',
    ].join('\n');

    const result = await instabox.exec(machineId, command, { timeoutSeconds: 60 });
    if (result?.timedOut || result?.exitCode !== 0) {
      const detail = String(result?.stderr || result?.stdout || '').trim().slice(-900);
      throw Object.assign(new Error(
        detail.includes('SCRCPY_INSTALL_PERMISSION_DENIED')
          ? 'The Android mirror needs scrcpy and xdotool, but this machine could not install them.'
          : detail.includes('ANDROID_ADB_DEVICE_NOT_FOUND')
            ? 'The Android display is not visible to ADB yet. Sync status and retry.'
            : detail.includes('INSTABOX_DESKTOP_DISPLAY_NOT_FOUND')
              ? 'InstaBox has not exposed its desktop display yet. Try opening the phone again shortly.'
              : 'The Android mirror could not open on the desktop.' + (detail ? ' ' + detail : ''),
      ), { status: 502, code: 'ANDROID_SCREEN_MIRROR_FAILED' });
    }
    return true;
  }

  function validateScreenInput(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw Object.assign(new Error('A screen input command is required.'), { status: 400, code: 'INVALID_SCREEN_INPUT' });
    }
    const coordinate = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    if (input.type === 'tap') {
      if (!coordinate(input.x) || !coordinate(input.y)) {
        throw Object.assign(new Error('Tap coordinates must be between 0 and 1.'), { status: 400, code: 'INVALID_SCREEN_INPUT' });
      }
      return { type: 'tap', x: input.x, y: input.y };
    }
    if (input.type === 'swipe') {
      if (![input.x, input.y, input.endX, input.endY].every(coordinate)) {
        throw Object.assign(new Error('Swipe coordinates must be between 0 and 1.'), { status: 400, code: 'INVALID_SCREEN_INPUT' });
      }
      const durationMs = Math.max(100, Math.min(1000, Math.round(Number(input.durationMs) || 250)));
      return { type: 'swipe', x: input.x, y: input.y, endX: input.endX, endY: input.endY, durationMs };
    }
    throw Object.assign(new Error('Only tap and swipe screen input is supported.'), { status: 400, code: 'INVALID_SCREEN_INPUT' });
  }

  // Mobile browsers can synthesize mouse clicks after touch input in embedded desktop viewers.
  // Send one validated Android input event directly over ADB instead of passing the touch through
  // the remote desktop's mouse layer. The InstaBox display is pinned to 480x854 on stream open.
  async function injectScreenInput(machineId, input) {
    const normalized = validateScreenInput(input);
    const width = 480;
    const height = 854;
    const px = (value, size) => Math.max(0, Math.min(size - 1, Math.round(value * size)));
    const x = px(normalized.x, width);
    const y = px(normalized.y, height);
    const serial = 'serial="$(adb devices | awk \'NR>1 && $2=="device" && $1=="emulator-5554" {print $1; exit}\')"; ' +
      '[ -n "$serial" ] || serial="$(adb devices | awk \'NR>1 && $2=="device" {print $1; exit}\')"; ' +
      '[ -n "$serial" ] || { echo "ANDROID_ADB_DEVICE_NOT_FOUND" >&2; exit 71; }; ';
    const action = normalized.type === 'tap'
      ? 'adb -s "$serial" shell input tap ' + x + ' ' + y
      : 'adb -s "$serial" shell input swipe ' + x + ' ' + y + ' ' +
        px(normalized.endX, width) + ' ' + px(normalized.endY, height) + ' ' + normalized.durationMs;
    const result = await instabox.exec(machineId, 'set -eu; ' + serial + action, { timeoutSeconds: 8 });
    if (result?.timedOut || result?.exitCode !== 0) {
      const detail = String(result?.stderr || result?.stdout || '');
      throw Object.assign(new Error(detail.includes('ANDROID_ADB_DEVICE_NOT_FOUND')
        ? 'The Android screen is not connected to ADB yet. Reopen the phone and retry.'
        : 'The Android touch input could not be delivered.'), { status: 502, code: 'ANDROID_INPUT_FAILED' });
    }
    return { sent: true, type: normalized.type };
  }

  async function launchWebApp(machineId, appId) {
    const app = WEB_APPS[appId];
    if (!app) throw Object.assign(new Error('Choose an app from the supported web-app list.'), { status: 400, code: 'WEB_APP_NOT_ALLOWED' });
    const command = [
      'set -eu',
      'serial="$(adb devices | awk \'NR>1 && $2=="device" && $1=="emulator-5554" {print $1; exit}\')"',
      'if [ -z "$serial" ]; then serial="$(adb devices | awk \'NR>1 && $2=="device" {print $1; exit}\')"; fi',
      '[ -n "$serial" ] || { echo "ANDROID_ADB_DEVICE_NOT_FOUND" >&2; exit 71; }',
      'adb -s "$serial" shell pm path com.android.chrome 2>/dev/null | grep -q "package:" || { echo "CHROME_NOT_INSTALLED" >&2; exit 72; }',
      'adb -s "$serial" shell am start -a android.intent.action.VIEW -d "' + app.url + '" -p com.android.chrome',
    ].join(' && ');
    const result = await instabox.exec(machineId, command, { timeoutSeconds: 25 });
    if (result?.timedOut || result?.exitCode !== 0) {
      const detail = String(result?.stderr || result?.stdout || '').trim();
      if (detail.includes('CHROME_NOT_INSTALLED')) {
        throw Object.assign(new Error('Install Chrome from Aurora Store first, then open this web app again.'), { status: 409, code: 'CHROME_NOT_INSTALLED' });
      }
      if (detail.includes('ANDROID_ADB_DEVICE_NOT_FOUND')) {
        throw Object.assign(new Error('The Android device is not connected to ADB yet. Sync status and retry.'), { status: 409, code: 'ANDROID_ADB_NOT_READY' });
      }
      throw Object.assign(new Error('Could not open ' + app.label + ' in Chrome.'), { status: 502, code: 'WEB_APP_LAUNCH_FAILED' });
    }
    return { appId, label: app.label, mode: 'web', opened: true };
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

    if (request.method === 'POST' && action === 'input') {
      if (!LIVE_STATES.has(node.node_state)) {
        throw Object.assign(new Error('The phone must be running and verified before sending touch input.'), { status: 409, code: 'DEVICE_NOT_READY' });
      }
      const sent = await injectScreenInput(machineId, await readJson(request));
      send(response, 200, sent);
      return true;
    }

    if (request.method === 'POST' && action === 'launch') {
      if (!LIVE_STATES.has(node.node_state)) {
        throw Object.assign(new Error('The phone must be running and verified before opening an app.'), { status: 409, code: 'DEVICE_NOT_READY' });
      }
      const input = await readJson(request);
      const launched = await launchWebApp(machineId, String(input.appId || ''));
      send(response, 200, launched);
      return true;
    }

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
      await ensureAndroidScreenWindow(machineId);
      // Returned once, to this owner only. Never stored or logged; the caller must treat it as a bearer credential.
      const link = await instabox.desktopStreamUrl(machineId, { viewOnly: input.viewOnly === true, ttlSeconds: intIn(input.ttlSeconds, 60, 600, 600) });
      send(response, 200, { url: link.url, expiresAt: link.expiresAt });
      return true;
    }
    return false;
  };
}
