import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import os from 'node:os';

const execFile = promisify(execFileCallback);
const PORT = Number(process.env.GRIXDROID_NREDROID_AGENT_PORT || 8091);
const HOST = process.env.GRIXDROID_NREDROID_AGENT_HOST || '127.0.0.1';
const TOKEN = process.env.GRIXDROID_NREDROID_AGENT_TOKEN || '';
const DATA_ROOT = resolve(process.env.GRIXDROID_NREDROID_DATA_ROOT || './.grixdroid-nredroid-data');
const DOCKER = process.env.DOCKER_PATH || 'docker';
const ADB = process.env.ADB_PATH || 'adb';
const MAX_BODY = 16 * 1024;
const VERSIONS = Object.freeze({
  '14': 'redroid/redroid:14.0.0_64only-latest',
  '15': 'redroid/redroid:15.0.0_64only-latest',
  '16': 'redroid/redroid:16.0.0_64only-latest',
  '17': 'redroid/redroid:17.0.0_64only-latest',
});
const ID_RE = /^nr_[a-f0-9-]{36}$/i;

async function command(file, args, timeout = 30000) {
  try {
    const result = await execFile(file, args, { timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    return { stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
  } catch (error) {
    const wrapped = new Error(String(error.stderr || error.message || 'Host command failed').slice(0, 500));
    wrapped.code = error.code === 'ENOENT' ? 'HOST_DEPENDENCY_MISSING' : 'HOST_COMMAND_FAILED';
    wrapped.status = error.code === 'ENOENT' ? 503 : 502;
    throw wrapped;
  }
}

async function hasPath(path) {
  try { await access(path, constants.R_OK | constants.W_OK); return true; } catch { return false; }
}

async function allocatePort() {
  const { createServer: makeServer } = await import('node:net');
  return new Promise((resolvePort, reject) => {
    const server = makeServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return server.close(() => reject(new Error('Could not allocate local ADB port.')));
      const port = address.port;
      server.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}

async function inspect(id) {
  if (!ID_RE.test(String(id))) throw Object.assign(new Error('Invalid Nredroid device id.'), { status: 400 });
  const name = 'grix-nredroid-' + id.slice(3);
  const result = await command(DOCKER, ['inspect', name]);
  const parsed = JSON.parse(result.stdout)[0];
  if (!parsed || parsed.Config?.Labels?.['grixdroid.device-id'] !== id) {
    throw Object.assign(new Error('Nredroid device not found.'), { status: 404 });
  }
  const binding = parsed.NetworkSettings?.Ports?.['5555/tcp']?.[0];
  return {
    id, name, state: parsed.State?.Status || 'unknown',
    running: Boolean(parsed.State?.Running),
    adbHost: '127.0.0.1',
    adbPort: binding ? Number(binding.HostPort) : null,
    androidVersion: parsed.Config?.Labels?.['grixdroid.android-version'] || '14',
    dataPath: parsed.Mounts?.find((mount) => mount.Destination === '/data')?.Source || null,
  };
}

async function health() {
  const [docker, binder, binderfs, ashmem] = await Promise.all([
    command(DOCKER, ['info', '--format', '{{.ServerVersion}}']).then((r) => r.stdout).catch((e) => ({ error: e.message, code: e.code })),
    hasPath('/dev/binder'),
    hasPath('/dev/binderfs'),
    hasPath('/dev/ashmem'),
  ]);
  const dockerOk = typeof docker === 'string' && docker.length > 0;
  const binderOk = binder || binderfs;
  return {
    ok: dockerOk && binderOk,
    provider: 'nredroid',
    docker: dockerOk ? { version: docker } : docker,
    kernel: { binder, binderfs, ashmem },
    host: { cpuCount: os.cpus().length, memoryGiB: Math.round(os.totalmem() / 1024 ** 3 * 10) / 10 },
    gpu: await hasPath('/dev/dri'),
    browserStreamingConfigured: Boolean(process.env.GRIXDROID_NREDROID_STREAM_HEALTH_URL),
    browserStreaming: false,
    note: 'Android containers are not browser-ready until an external stream gateway passes the per-device verification check.',
  };
}

async function listDevices() {
  const ids = (await command(DOCKER, ['ps', '-aq', '--filter', 'label=grixdroid.provider=nredroid'])).stdout.split(/\s+/).filter(Boolean);
  const devices = [];
  for (const containerId of ids) {
    const result = await command(DOCKER, ['inspect', containerId]);
    const item = JSON.parse(result.stdout)[0];
    const id = item?.Config?.Labels?.['grixdroid.device-id'];
    if (id && ID_RE.test(id)) {
      try { devices.push(await inspect(id)); } catch { /* container disappeared during inventory */ }
    }
  }
  return devices;
}

async function createDevice(input) {
  const version = String(input.androidVersion || '14');
  const image = VERSIONS[version];
  if (!image) throw Object.assign(new Error('Supported Nredroid Android versions are 14, 15, 16 and 17.'), { status: 400 });
  const id = 'nr_' + randomUUID();
  const name = 'grix-nredroid-' + id.slice(3);
  const dataPath = join(DATA_ROOT, id);
  const width = Math.min(1440, Math.max(360, Math.floor(Number(input.width) || 720)));
  const height = Math.min(3200, Math.max(640, Math.floor(Number(input.height) || 1280)));
  const dpi = Math.min(640, Math.max(120, Math.floor(Number(input.dpi) || 320)));
  const port = await allocatePort();
  const cpuLimit = Number(process.env.GRIXDROID_NREDROID_DEVICE_CPUS || 2);
  const memoryLimitGiB = Number(process.env.GRIXDROID_NREDROID_DEVICE_MEMORY_GIB || 3);
  if (!Number.isFinite(cpuLimit) || cpuLimit < 0.5 || cpuLimit > 16 ||
      !Number.isFinite(memoryLimitGiB) || memoryLimitGiB < 1 || memoryLimitGiB > 32) {
    throw Object.assign(new Error('Nredroid per-device CPU and memory limits are outside safe bounds.'), { status: 400 });
  }
  await mkdir(dataPath, { recursive: true, mode: 0o700 });
  const args = [
    'run', '--detach', '--name', name, '--restart', 'unless-stopped',
    '--label', 'grixdroid.provider=nredroid', '--label', 'grixdroid.device-id=' + id,
    '--label', 'grixdroid.android-version=' + version,
    '--privileged', '--cpus', String(cpuLimit), '--memory', Math.ceil(memoryLimitGiB * 1024) + 'm',
    '--mount', 'type=bind,source=' + dataPath + ',target=/data',
    '--publish', '127.0.0.1:' + port + ':5555',
    image,
    'androidboot.redroid_width=' + width,
    'androidboot.redroid_height=' + height,
    'androidboot.redroid_dpi=' + dpi,
    'androidboot.redroid_gpu_mode=' + (process.env.GRIXDROID_NREDROID_GPU_MODE === 'host' ? 'host' : 'guest'),
  ];
  await command(DOCKER, args, 120000);
  return { ...(await inspect(id)), state: 'starting', persistentStorage: true, browserStreaming: false };
}

async function verifyDevice(id) {
  const device = await inspect(id);
  const checks = {};
  checks.containerRunning = { ok: device.running, reason: device.running ? null : 'container_not_running' };
  if (!device.running || !device.adbPort) {
    return { ready: false, checks, failed: ['containerRunning', 'adbHealthy', 'bootCompleted', 'storageMounted', 'streamingHealthy'], handshake: {} };
  }
  const serial = device.adbHost + ':' + device.adbPort;
  const adbConnect = await command(ADB, ['connect', serial], 15000).then(() => true).catch(() => false);
  const adbState = adbConnect ? await command(ADB, ['-s', serial, 'get-state'], 15000).then((r) => r.stdout === 'device').catch(() => false) : false;
  checks.adbHealthy = { ok: adbState, reason: adbState ? null : 'adb_not_ready' };
  const boot = adbState ? await command(ADB, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], 15000).then((r) => r.stdout === '1').catch(() => false) : false;
  checks.bootCompleted = { ok: boot, reason: boot ? null : 'android_boot_incomplete' };
  const storage = boot ? await command(ADB, ['-s', serial, 'shell', 'sh', '-c', 'test -d /data && test -w /data'], 15000).then(() => true).catch(() => false) : false;
  checks.storageMounted = { ok: storage, reason: storage ? null : 'persistent_data_not_writable' };

  let streaming = false;
  const probeUrl = process.env.GRIXDROID_NREDROID_STREAM_HEALTH_URL;
  if (probeUrl && boot) {
    try {
      const response = await fetch(probeUrl.replace(/\{deviceId\}/g, encodeURIComponent(id)), { signal: AbortSignal.timeout(5000), headers: { 'x-grixdroid-device-id': id } });
      const data = await response.json();
      streaming = response.ok && (data.ready === true || data.streamingHealthy === true);
    } catch { streaming = false; }
  }
  checks.streamingHealthy = { ok: streaming, reason: streaming ? null : 'browser_stream_gateway_not_verified' };
  const failed = Object.entries(checks).filter(([, value]) => !value.ok).map(([key]) => key);
  return {
    ready: failed.length === 0, checks, failed,
    handshake: {
      bootCompleted: boot, adbHealthy: adbState, storageMounted: storage,
      streamingHealthy: streaming, androidVersion: device.androidVersion,
      browserStreaming: streaming,
    },
  };
}

async function listOrGet(id) {
  return inspect(id);
}

function authorized(request, token = TOKEN) {
  const supplied = String(request.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied); const b = Buffer.from(token || '');
  return Boolean(token) && a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(request) {
  let size = 0; const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large.'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON body.'), { status: 400 }); }
}

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

export function createNredroidWorkerAgent({ env = process.env, logger = console } = {}) {
  if (!env.GRIXDROID_NREDROID_AGENT_TOKEN || env.GRIXDROID_NREDROID_AGENT_TOKEN.length < 32) {
    throw new Error('GRIXDROID_NREDROID_AGENT_TOKEN must be at least 32 characters.');
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/healthz') return send(response, 200, { ok: true, service: 'grixdroid-nredroid-worker' });
    if (!authorized(request, env.GRIXDROID_NREDROID_AGENT_TOKEN)) return send(response, 401, { error: 'Unauthorized.' });
    try {
      if (request.method === 'GET' && url.pathname === '/api/v1/health') return send(response, 200, await health());
      if (request.method === 'GET' && url.pathname === '/api/v1/devices') return send(response, 200, { devices: await listDevices() });
      if (request.method === 'POST' && url.pathname === '/api/v1/devices') return send(response, 202, await createDevice(await readJson(request)));
      const match = url.pathname.match(/^\/api\/v1\/devices\/(nr_[a-f0-9-]{36})(?:\/(verify|start|pause|resume|stop|delete))?$/i);
      if (!match) return send(response, 404, { error: 'Not found.' });
      const [, id, action] = match;
      if (request.method === 'GET' && !action) return send(response, 200, await listOrGet(id));
      if (request.method === 'POST' && action === 'verify') return send(response, 200, await verifyDevice(id));
      if (request.method === 'POST' && ['start', 'resume'].includes(action)) {
        const device = await inspect(id);
        await command(DOCKER, [device.state === 'paused' ? 'unpause' : 'start', device.name]);
        return send(response, 200, await inspect(id));
      }
      if (request.method === 'POST' && action === 'pause') {
        const device = await inspect(id); await command(DOCKER, ['pause', device.name]);
        return send(response, 200, await inspect(id));
      }
      if (request.method === 'POST' && action === 'stop') {
        const device = await inspect(id); await command(DOCKER, ['stop', '--time', '10', device.name]);
        return send(response, 200, await inspect(id));
      }
      if (request.method === 'DELETE' && action === 'delete') {
        const device = await inspect(id);
        await command(DOCKER, ['rm', '--force', device.name]);
        // Persistent /data directory is deliberately retained. Data deletion is a separate manual host operation.
        return send(response, 200, { deleted: true, storagePreserved: true, id: device.id });
      }
      return send(response, 405, { error: 'Method not allowed.' });
    } catch (error) {
      logger.error?.('[grixdroid-nredroid-agent]', error.code || 'ERROR', String(error.message || '').slice(0, 250));
      return send(response, error.status || 500, { error: String(error.message || 'Worker operation failed.'), code: error.code || 'NREDROID_AGENT_ERROR' });
    }
  });
  return { server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { server } = createNredroidWorkerAgent();
  server.listen(PORT, HOST, () => console.log('GRIXDroid Nredroid worker listening on ' + HOST + ':' + PORT));
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
