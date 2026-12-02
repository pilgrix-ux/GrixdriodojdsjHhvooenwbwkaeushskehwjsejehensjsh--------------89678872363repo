import { INSTABOX_ANDROID_FACTS, InstaBoxAdapter } from './provider-adapters.mjs';

const SERIAL = /^[A-Za-z0-9._:-]{1,64}$/;
const PNG_MAGIC = '89504e470d0a1a0a';
const MIN_SCREENSHOT_BYTES = 2048;
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseAdbDevices(stdout = '') {
  return String(stdout).split('\n').slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2 && SERIAL.test(parts[0]))
    .map(([serial, state]) => ({ serial, state }));
}

/** InstaBox lists the phone as emulator-5554 or 127.0.0.1:5555; both can appear for the same phone. */
export function pickAdbSerial(devices) {
  const online = devices.filter((device) => device.state === 'device');
  return online.find((d) => d.serial === 'emulator-5554')?.serial || online[0]?.serial || null;
}

const ok = (result) => result && result.exitCode === 0 && !result.timedOut;

/**
 * Runs the Grix readiness checks against one InstaBox Android machine.
 * Nothing here trusts the provider's own "running" state.
 *
 * Returns { ready, failed, checks, handshake } where handshake is the shape
 * DistributedProviderPool.markReady expects. No stream URL is ever kept in the result.
 */
export async function checkInstaBoxAndroid(adapter, machineId, {
  timeoutMs = 180_000, pollMs = 3000, now = Date.now, sleep = sleepMs, probeStreamLink = true,
} = {}) {
  InstaBoxAdapter.machineId(machineId);
  const deadline = now() + timeoutMs;
  const left = () => Math.max(0, deadline - now());
  const checks = {
    machineRunning: { ok: false }, bootCompleted: { ok: false }, adbHealthy: { ok: false },
    storageMounted: { ok: false }, streamingHealthy: { ok: false },
  };
  const finish = (androidVersion = null) => {
    const failed = Object.entries(checks).filter(([, check]) => !check.ok).map(([name]) => name);
    return {
      ready: failed.length === 0,
      failed,
      checks,
      handshake: {
        bootCompleted: checks.bootCompleted.ok,
        adbHealthy: checks.adbHealthy.ok,
        storageMounted: checks.storageMounted.ok,
        streamingHealthy: checks.streamingHealthy.ok,
        androidVersion,
      },
    };
  };
  const safe = async (fn) => {
    try { return await fn(); } catch (error) { return { error: error?.code || error?.message || 'error' }; }
  };

  // 1. The machine must be running and reachable; exec only works on a running machine.
  for (;;) {
    const machine = await safe(() => adapter.getMachine(machineId));
    if (machine.error) checks.machineRunning.reason = machine.error;
    else {
      checks.machineRunning.state = machine.state;
      if (machine.state === 'error') { checks.machineRunning.reason = 'machine_error'; return finish(); }
      if (machine.state === 'running' && machine.runtime?.ready !== false && !machine.runtime?.hostUnreachable) { checks.machineRunning.ok = true; break; }
      checks.machineRunning.reason = machine.runtime?.hostUnreachable ? 'host_unreachable' : 'not_running';
    }
    if (left() <= 0) return finish();
    await sleep(pollMs);
  }

  // 2. Android boot. Poll with short bounded execs instead of one unbounded shell loop.
  const bootArgv = ['docker', 'exec', INSTABOX_ANDROID_FACTS.containerName, 'getprop', 'sys.boot_completed'];
  for (;;) {
    const result = await safe(() => adapter.exec(machineId, bootArgv, { timeoutSeconds: 20 }));
    if (!result.error && ok(result) && String(result.stdout).trim() === '1') { checks.bootCompleted.ok = true; break; }
    checks.bootCompleted.reason = result.error || 'sys.boot_completed is not 1';
    if (left() <= 0) return finish();
    await sleep(pollMs);
  }

  // 3. ADB. Empty list: connect once to 127.0.0.1:5555. Never connect while emulator-5554 is listed.
  let serial = null;
  let connected = false;
  for (;;) {
    const listed = await safe(() => adapter.exec(machineId, ['adb', 'devices'], { timeoutSeconds: 20 }));
    if (!listed.error && ok(listed)) {
      const devices = parseAdbDevices(listed.stdout);
      serial = pickAdbSerial(devices);
      if (serial) break;
      if (!connected && devices.length === 0) {
        connected = true;
        await safe(() => adapter.exec(machineId, ['adb', 'connect', INSTABOX_ANDROID_FACTS.adbFallbackAddress], { timeoutSeconds: 20 }));
        continue;
      }
      checks.adbHealthy.reason = devices.length ? 'device_not_online' : 'no_adb_device';
    } else checks.adbHealthy.reason = listed.error || 'adb_devices_failed';
    if (left() <= 0) return finish();
    await sleep(pollMs);
  }

  const release = await safe(() => adapter.exec(machineId, ['adb', '-s', serial, 'shell', 'getprop', 'ro.build.version.release'], { timeoutSeconds: 20 }));
  const androidVersion = !release.error && ok(release) ? String(release.stdout).trim() : null;
  if (androidVersion !== INSTABOX_ANDROID_FACTS.androidVersion) {
    checks.adbHealthy.reason = 'android_release_' + (androidVersion || 'unreadable');
    return finish(androidVersion);
  }
  // Verify a real PNG, not just exit code 0. exec output is UTF-8 text, so inspect the binary inside the machine.
  const shot = await safe(() => adapter.exec(machineId,
    'f=$(mktemp) && trap \'rm -f "$f"\' EXIT && adb -s ' + serial + ' exec-out screencap -p > "$f" && ' +
    'head -c 8 "$f" | od -An -tx1 | tr -d " \\n" && echo && wc -c < "$f"', { timeoutSeconds: 40 }));
  const [magic, size] = !shot.error && ok(shot) ? String(shot.stdout).trim().split('\n').map((line) => line.trim()) : [];
  if (magic !== PNG_MAGIC || !(Number(size) >= MIN_SCREENSHOT_BYTES)) {
    checks.adbHealthy.reason = shot.error || 'screencap_not_a_png';
    return finish(androidVersion);
  }
  checks.adbHealthy = { ok: true, serial, screenshotBytes: Number(size) };

  // 4. Storage: /data must be writable with free space and survive a write/read round trip.
  const storage = await safe(() => adapter.exec(machineId,
    'set -e; d=/data/home/.grixdroid; mkdir -p "$d"; m="$d/readiness"; printf ok > "$m"; test "$(cat "$m")" = ok; ' +
    'df -P /data | awk \'NR==2 {print $4}\'', { timeoutSeconds: 20 }));
  const freeKiB = !storage.error && ok(storage) ? Number(String(storage.stdout).trim().split('\n').pop()) : NaN;
  if (Number.isFinite(freeKiB) && freeKiB > 0) checks.storageMounted = { ok: true, freeKiB };
  else checks.storageMounted.reason = storage.error || 'data_not_writable';

  // 5. Streaming: the desktop must answer on VNC and a 60 s view-only link must be mintable. The link is discarded unread.
  const desktop = await safe(() => adapter.desktopStart(machineId));
  if (desktop.error) checks.streamingHealthy.reason = desktop.error;
  else if (desktop.installed === false) checks.streamingHealthy.reason = 'desktop_not_installed';
  else if (desktop.running !== true) checks.streamingHealthy.reason = 'desktop_not_running';
  else if (!probeStreamLink) checks.streamingHealthy.ok = true;
  else {
    const link = await safe(() => adapter.desktopStreamUrl(machineId, { viewOnly: true, ttlSeconds: 60 }));
    if (link.error) checks.streamingHealthy.reason = 'stream_link_' + link.error;
    else if (typeof link.url === 'string' && link.expiresAt) checks.streamingHealthy.ok = true;
    else checks.streamingHealthy.reason = 'stream_link_empty';
  }
  return finish(androidVersion);
}
