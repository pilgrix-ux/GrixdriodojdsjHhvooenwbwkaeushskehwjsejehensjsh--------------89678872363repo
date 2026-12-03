#!/usr/bin/env node
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const WORKER_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const SESSION_ID = '55555555-5555-4555-8555-555555555555';
const API_TOKEN = 'grixdroid-ci-worker-token-keep-local-only-2026';
const SETTING_VALUE = 'survives_worker_stop_and_start';

async function run(file, args, options = {}) {
  return execFileAsync(file, args, {
    encoding: options.encoding || 'utf8',
    timeout: options.timeout || 30000,
    maxBuffer: options.maxBuffer || 8 * 1024 * 1024,
    env: options.env || process.env,
  });
}

async function waitFor(check, description, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  throw new Error('Timed out waiting for ' + description + (lastError ? ': ' + lastError.message : '.'));
}

async function createAvd(avdManager, avdHome, sdkRoot, avdName, systemImage) {
  const env = { ...process.env, ANDROID_AVD_HOME: avdHome, ANDROID_SDK_ROOT: sdkRoot, ANDROID_HOME: sdkRoot };
  const child = spawn(avdManager, [
    'create', 'avd', '--name', avdName, '--package', systemImage, '--device', 'pixel_7', '--force',
  ], { env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-3000); });
  child.stdin.end('no\n');
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(true) : reject(new Error(stderr || 'avdmanager failed with exit code ' + code)));
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not bind the test control plane.');
  return address.port;
}

async function main() {
  const sdkRoot = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME;
  const runnerTemp = process.env.RUNNER_TEMP || os.tmpdir();
  // Give the worker an AVD it owns instead of attaching it to the emulator-runner's
  // already-running AVD. This makes the stop/restart persistence check deterministic.
  const avdHome = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
  const avdName = process.env.GRIXDROID_SMOKE_AVD_NAME || 'grixdroid-worker-persistence';
  const systemImage = process.env.GRIXDROID_SYSTEM_IMAGE || 'system-images;android-35;google_apis_playstore;x86_64';
  if (!sdkRoot) throw new Error('The Android Emulator smoke job did not provide ANDROID_SDK_ROOT or ANDROID_HOME.');

  const adb = process.env.ADB_PATH || path.join(sdkRoot, 'platform-tools', 'adb');
  const avdManager = process.env.AVDMANAGER_PATH || path.join(sdkRoot, 'cmdline-tools', 'latest', 'bin', 'avdmanager');
  await run(adb, ['start-server']);

  // Release the emulator-runner device so this worker owns the Android process.
  const listedSerial = (line) => line.trim().split(String.fromCharCode(9))[0].split(' ')[0];
  const initialDevices = String((await run(adb, ['devices'])).stdout);
  const initialSerials = initialDevices.split(String.fromCharCode(10)).map(listedSerial).filter((serial) => serial.startsWith('emulator-'));
  for (const initialSerial of initialSerials) {
    await run(adb, ['-s', initialSerial, 'emu', 'kill'], { timeout: 10000 }).catch(() => {});
    await waitFor(async () => {
      const currentDevices = String((await run(adb, ['devices'])).stdout);
      return !currentDevices.split(String.fromCharCode(10)).some((line) => listedSerial(line) === initialSerial);
    }, 'the emulator-runner device to shut down', 60000);
  }

  // Create an isolated AVD; the worker will start it, stop it, then start this same
  // AVD again. The AVD's userdata image stays under ANDROID_AVD_HOME across both boots.
  await createAvd(avdManager, avdHome, sdkRoot, avdName, systemImage);
  const port = 5554;
  const serial = 'emulator-' + port;
  const remainingDevices = String((await run(adb, ['devices'])).stdout);
  if (remainingDevices.split(String.fromCharCode(10)).some((line) => listedSerial(line) === serial)) {
    throw new Error('The worker smoke-test emulator port is still occupied: ' + serial);
  }

  const dataRoot = path.join(runnerTemp, 'grixdroid-worker-integration-data');
  const deviceDir = path.join(dataRoot, 'devices', REQUEST_ID);
  await mkdir(deviceDir, { recursive: true });
  await writeFile(path.join(deviceDir, 'device.json'), JSON.stringify({
    cloudDeviceId: DEVICE_ID,
    requestId: REQUEST_ID,
    userId: USER_ID,
    name: 'GRIXDroid CI Android',
    profile: 'compact',
    avdName,
    systemImage,
    avdHome,
    deviceDir,
    port,
    serial,
    state: 'stopped',
    androidRelease: null,
    resolution: { width: 0, height: 0 },
  }, null, 2), { mode: 0o600 });

  // A tiny local PostgREST-shaped control plane keeps this integration test independent
  // from any real Supabase project or production credentials.
  const controlPlane = createServer(async (req, res) => {
    for await (const _chunk of req) { /* Drain the small RPC body. */ }
    const route = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (route === '/rest/v1/cloud_device_sessions') {
      if (req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' })
          .end(JSON.stringify([{ id: SESSION_ID }]));
        return;
      }
      if (req.method === 'PATCH') {
        res.writeHead(204).end();
        return;
      }
    }
    const rpc = route.startsWith('/rest/v1/rpc/') ? route.slice('/rest/v1/rpc/'.length) : '';
    if (req.method === 'POST' && rpc === 'grixdroid_claim_device_request') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
      return;
    }
    if (req.method === 'POST' && rpc) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  const controlPort = await listen(controlPlane);

  const apiPort = await (async () => {
    const { createServer: makeServer } = await import('node:net');
    const probe = makeServer();
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const address = probe.address();
    if (!address || typeof address === 'string') throw new Error('Could not allocate a worker API port.');
    await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
    return address.port;
  })();

  const workerEnv = {
    ...process.env,
    ANDROID_SDK_ROOT: sdkRoot,
    ANDROID_AVD_HOME: avdHome,
    GRIXDROID_DATA_ROOT: dataRoot,
    GRIXDROID_SYSTEM_IMAGE: systemImage,
    GRIXDROID_WORKER_ID: WORKER_ID,
    GRIXDROID_WORKER_HOST: '127.0.0.1',
    GRIXDROID_WORKER_PORT: String(apiPort),
    GRIXDROID_WORKER_API_TOKEN: API_TOKEN,
    GRIXDROID_MAX_DEVICES: '1',
    GRIXDROID_POLL_MS: '1500',
    GRIXDROID_ACCEL: 'auto',
    GRIXDROID_GPU_MODE: 'swiftshader_indirect',
    GRIXDROID_ENABLE_SOFTWARE_EMULATION: '0',
    SUPABASE_URL: 'http://127.0.0.1:' + controlPort,
    SUPABASE_SERVICE_ROLE_KEY: 'ci-only-fake-service-role-key',
  };

  let worker = null;
  try {
    worker = spawn(process.execPath, [path.resolve('server/cloud-worker.mjs')], {
      cwd: process.cwd(),
      env: workerEnv,
      stdio: 'inherit',
    });

    await waitFor(async () => {
      if (worker.exitCode !== null) throw new Error('The Android worker exited with code ' + worker.exitCode + '.');
      const response = await fetch('http://127.0.0.1:' + apiPort + '/api/v1/health').catch(() => null);
      return response && response.ok ? true : false;
    }, 'the real Android worker API to start');

    const api = async (method, route) => {
      const response = await fetch('http://127.0.0.1:' + apiPort + route, {
        method,
        headers: { Authorization: 'Bearer ' + API_TOKEN, 'Content-Type': 'application/json' },
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error('Worker ' + method + ' ' + route + ' failed (' + response.status + '): ' + (body.error || 'unknown error'));
      return body;
    };

    await api('POST', '/api/v1/devices/' + DEVICE_ID + '/start');
    const listBefore = await waitFor(async () => {
      const result = await api('GET', '/api/v1/devices');
      const device = result.devices?.find((item) => item.id === DEVICE_ID && item.state === 'running');
      return device || false;
    }, 'the restored Android device to report running');

    if (Number(listBefore.androidSdk) < 35 || !listBefore.hasPlayStore || !listBefore.hasGooglePlayServices) {
      throw new Error('Worker did not verify the Android 15 Play Store system image: ' + JSON.stringify(listBefore));
    }

    // Probe Android's durable SettingsProvider database rather than shared-storage/FUSE.
    // This tests the userdata image without relying on external-storage mount timing.
    await run(adb, ['-s', serial, 'shell', 'settings', 'put', 'global', 'grixdroid_persistence_probe', SETTING_VALUE]);
    const writtenValue = String((await run(adb, ['-s', serial, 'shell', 'settings', 'get', 'global', 'grixdroid_persistence_probe'])).stdout).trim();
    if (writtenValue !== SETTING_VALUE) {
      throw new Error('Android did not persist the probe value before shutdown (found: ' + writtenValue + ').');
    }

    console.log('[smoke] Asking GRIXDroid worker to stop the Android device without wiping it.');
    const stopped = await api('POST', '/api/v1/devices/' + DEVICE_ID + '/stop');
    if (!stopped.dataPreserved) throw new Error('Worker did not confirm that AVD data was preserved.');
    if (stopped.device?.state !== 'stopped') throw new Error('Worker returned before Android shutdown was complete.');
    await run(adb, ['-s', serial, 'wait-for-disconnect'], { timeout: 45000 }).catch(() => {});
    await sleep(1500);

    console.log('[smoke] Asking GRIXDroid worker to start the same AVD again.');
    const restarted = await api('POST', '/api/v1/devices/' + DEVICE_ID + '/start');
    if (restarted.device?.state !== 'running') throw new Error('Worker did not return the restarted device to running state.');

    const retainedValue = String((await run(adb, ['-s', serial, 'shell', 'settings', 'get', 'global', 'grixdroid_persistence_probe'])).stdout).trim();
    if (retainedValue !== SETTING_VALUE) {
      throw new Error('Android Settings data did not survive the worker stop/start cycle (found: ' + retainedValue + ').');
    }

    const after = (await api('GET', '/api/v1/devices')).devices?.find((item) => item.id === DEVICE_ID);
    if (!after || after.state !== 'running' || !after.hasPlayStore || !after.hasGooglePlayServices) {
      throw new Error('The restarted real Android device failed its runtime verification.');
    }

    const screenshot = await run(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
    await writeFile(path.join(runnerTemp, 'grixdroid-playstore.png'), screenshot.stdout);
    const fingerprint = await run(adb, ['-s', serial, 'shell', 'getprop', 'ro.build.fingerprint']);
    await writeFile(path.join(runnerTemp, 'grixdroid-android-fingerprint.txt'), fingerprint.stdout);
    const activities = await run(adb, ['-s', serial, 'shell', 'dumpsys', 'activity', 'activities']);
    await writeFile(path.join(runnerTemp, 'grixdroid-android-activities.txt'), activities.stdout);
    await writeFile(path.join(runnerTemp, 'grixdroid-android-smoke.txt'),
      'Passed: real Android API ' + after.androidSdk + ', Android ' + after.androidRelease +
      ', Play Store + Google Play services verified, and a SettingsProvider value survived GRIXDroid worker stop/start.\n');

    console.log('[smoke] PASS: GRIXDroid worker stopped and restarted real Android ' + after.androidRelease +
      ' with Play Store; an Android SettingsProvider value was retained.');
  } finally {
    if (worker && worker.exitCode === null) {
      worker.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => worker.once('exit', resolve)),
        sleep(10000),
      ]);
      if (worker.exitCode === null) worker.kill('SIGKILL');
    }
    await new Promise((resolve) => controlPlane.close(() => resolve()));
  }
}

main().catch((error) => {
  console.error('[smoke] FAILED:', error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
