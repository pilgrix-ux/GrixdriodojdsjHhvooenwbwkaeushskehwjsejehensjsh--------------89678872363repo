import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProviderAdapters, assessInstaBoxPlan, summarizeMachine, INSTABOX_ANDROID_FACTS } from './provider-adapters.mjs';
import { checkInstaBoxAndroid } from './instabox-readiness.mjs';
import { checkNredroidAndroid } from './nredroid-readiness.mjs';
import { createCustomerRoutes } from './instabox-customer.mjs';
import { DistributedProviderPool } from './provider-pool.mjs';
import { ProviderRegistry } from './provider-registry.mjs';
import { createPhoneWorkerRoutes } from './phone-worker-routes.mjs';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY_BYTES = 64 * 1024;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(name + ' is required.');
  return value;
}

const COUNTED_NODE_STATES = new Set(['provisioning', 'ready', 'busy']);

function isCountedActiveNode(node, now = Date.now()) {
  if (!COUNTED_NODE_STATES.has(node.node_state)) return false;
  // Null deadlines are legacy/non-expiring registrations. Explicit deadlines must be valid and future.
  if (node.session_expires_at == null || node.session_expires_at === '') return true;
  const deadline = Date.parse(node.session_expires_at);
  return Number.isFinite(deadline) && deadline > now;
}
const MACHINE_PATH = '(m_[a-z2-7]{26})';

export function parseProviderConfig(raw = process.env.PROVIDER_POOL_CONFIG_JSON || '[]', env = process.env) {
  const providers = JSON.parse(raw);
  if (!Array.isArray(providers)) throw new Error('PROVIDER_POOL_CONFIG_JSON must be a JSON array.');
  const ids = new Set();
  for (const p of providers) {
    if (!p || !['freestyle', 'instabox', 'nredroid'].includes(p.id)) throw new Error('Unsupported provider id. Supported providers: freestyle, instabox and nredroid.');
    if (ids.has(p.id)) throw new Error('Duplicate provider configuration: ' + p.id);
    ids.add(p.id);
    for (const key of ['maxConcurrent', 'maxSessionSeconds', 'vcpusPerDevice', 'memoryGibPerDevice', 'monthlyVcpuHours', 'monthlyMemoryGibHours', 'remainingVcpuHours', 'remainingMemoryGibHours']) {
      if (!Number.isFinite(Number(p[key])) || Number(p[key]) < 0) throw new Error('Provider ' + p.id + ' requires a non-negative numeric ' + key + '.');
    }
    if (p.enabled && p.health !== 'healthy') throw new Error('Enabled provider ' + p.id + ' must explicitly have health="healthy".');
    if (p.enabled && p.id === 'instabox' && env.INSTABOX_ALLOW_PAID_PLAN !== 'true') {
      // Free plan: one machine, runs start at 120 minutes. Paid limits need an explicit operator opt-in.
      if (Number(p.maxConcurrent) > INSTABOX_ANDROID_FACTS.freePlan.runningAtOnce) throw new Error('InstaBox maxConcurrent cannot exceed 1 on the Free plan (set INSTABOX_ALLOW_PAID_PLAN=true only for a paid plan).');
      if (Number(p.maxSessionSeconds) > INSTABOX_ANDROID_FACTS.freePlan.initialRunSeconds) throw new Error('InstaBox maxSessionSeconds cannot exceed 7200 on the Free plan.');
    }
    if (p.enabled && p.id === 'nredroid' && (!env.GRIXDROID_NREDROID_AGENT_URL || !env.GRIXDROID_NREDROID_AGENT_TOKEN)) {
      throw new Error('GRIXDROID_NREDROID_AGENT_URL and GRIXDROID_NREDROID_AGENT_TOKEN are required before Nredroid can be enabled.');
    }
    if (p.enabled && p.id === 'freestyle' && !env.FREESTYLE_ANDROID_SNAPSHOT_ID) {
      throw new Error('FREESTYLE_ANDROID_SNAPSHOT_ID is required before Freestyle can be enabled.');
    }
  }
  return providers;
}

function authorized(request, token) {
  const header = request.headers.authorization || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large.'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }); }
}

function send(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

const intIn = (value, min, max, fallback) => Math.min(max, Math.max(min, Number.isFinite(Number(value)) && value !== undefined ? Math.floor(Number(value)) : fallback));

export function createProviderService({ env = process.env, logger = console, adapters: injectedAdapters, registry: injectedRegistry, fetchImpl } = {}) {
  const token = env.GRIXDROID_PROVIDER_SERVICE_TOKEN;
  if (!token || token.length < 32) throw new Error('GRIXDROID_PROVIDER_SERVICE_TOKEN must be set to a random value of at least 32 characters.');
  if (!env.SUPABASE_URL || !env.SUPABASE_API_KEY) {
    throw new Error('SUPABASE_URL and SUPABASE_API_KEY are required. Use a server-only sb_secret_ API key, or a legacy API key plus a valid service_role JWT.');
  }
  const providers = parseProviderConfig(env.PROVIDER_POOL_CONFIG_JSON || '[]', env);
  const registry = injectedRegistry || new ProviderRegistry({
    url: env.SUPABASE_URL,
    apiKey: env.SUPABASE_API_KEY,
    serviceRoleJwt: env.SUPABASE_SERVICE_ROLE_JWT,
    fetchImpl,
  });
  const adapters = injectedAdapters || createProviderAdapters({
    freestyle: { apiKey: env.FREESTYLE_API_KEY, snapshotId: env.FREESTYLE_ANDROID_SNAPSHOT_ID, fetchImpl },
    instabox: { apiKey: env.INSTABOX_API_KEY, allowPaidPlan: env.INSTABOX_ALLOW_PAID_PLAN === 'true', fetchImpl },
    nredroid: { agentUrl: env.GRIXDROID_NREDROID_AGENT_URL, token: env.GRIXDROID_NREDROID_AGENT_TOKEN, fetchImpl },
  });
  const instabox = adapters.find((adapter) => adapter.id === 'instabox');
  const nredroid = adapters.find((adapter) => adapter.id === 'nredroid');
  const pool = new DistributedProviderPool({
    adapters,
    registry,
    readinessChecks: { instabox: checkInstaBoxAndroid, nredroid: checkNredroidAndroid },
    // Live occupancy comes from the registry; the configured number can only raise it, never hide a running device.
    providerSnapshots: async () => {
      const nodes = await registry.listProviders();
      return Promise.all(providers.map(async (p) => {
        const adapter = adapters.find((a) => a.id === p.id);
        let liveHealth = p.health;
        let host = null;
        if (p.enabled && p.id === 'nredroid') {
          try {
            host = await adapter.health();
            liveHealth = host?.ok === true ? 'healthy' : 'unhealthy';
          } catch {
            liveHealth = 'unhealthy';
          }
        }
        return {
          ...p,
          health: liveHealth,
          // Capabilities are facts about the adapter; configuration may only withhold them, never grant them.
          interactiveAndroid: Boolean(adapter?.interactiveAndroid) && p.interactiveAndroid !== false,
          persistentStorage: Boolean(adapter?.persistentStorage) && p.persistentStorage !== false,
          supportsBrowserStreaming: adapter?.supportsBrowserStreaming !== false,
          ...(adapter?.androidVersions ? { androidVersions: adapter.androidVersions } : {}),
          ...(host ? { hostCapacity: host.host || null, hostKernel: host.kernel || null, hostGpu: host.gpu === true } : {}),
          running: Math.max(Number(p.running) || 0, nodes.filter((n) => n.provider_id === p.id && isCountedActiveNode(n)).length),
        };
      }));
    },
  });

  async function registeredInstaBoxNode(machineId) {
    const node = await pool.findNode('instabox', machineId);
    if (!node) throw Object.assign(new Error('That InstaBox machine is not a registered Grix device.'), { status: 404, code: 'NODE_NOT_REGISTERED' });
    return node;
  }

  async function handleInstaBox(request, url, response) {
    if (!instabox) return false;
    const path = url.pathname;
    if (request.method === 'GET' && path === '/v1/instabox/usage') {
      const usage = await instabox.getUsage();
      send(response, 200, { plan: assessInstaBoxPlan(usage), facts: INSTABOX_ANDROID_FACTS });
      return true;
    }
    if (request.method === 'GET' && path === '/v1/instabox/templates') {
      const result = await instabox.listTemplates();
      const templates = Array.isArray(result?.templates) ? result.templates : (Array.isArray(result) ? result : []);
      send(response, 200, { templates: templates.filter((item) => item && typeof item.id === 'string').map((item) => ({
        id: item.id,
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(typeof item.type === 'string' ? { type: item.type } : {}),
        ...(typeof item.arch === 'string' ? { arch: item.arch } : {}),
        ...(typeof item.architecture === 'string' ? { architecture: item.architecture } : {}),
        ...(typeof item.androidVersion === 'string' ? { androidVersion: item.androidVersion } : {}),
        ...(typeof item.default === 'boolean' ? { default: item.default } : {}),
        ...(typeof item.creatable === 'boolean' ? { creatable: item.creatable } : {}),
        ...(typeof item.restricted === 'boolean' ? { restricted: item.restricted } : {}),
        ...(typeof item.hidden === 'boolean' ? { hidden: item.hidden } : {}),
      })) });
      return true;
    }
    if (request.method === 'GET' && path === '/v1/instabox/machines') {
      const result = await instabox.listMachines({ limit: intIn(url.searchParams.get('limit'), 1, 200, 50), cursor: url.searchParams.get('cursor') || undefined });
      send(response, 200, { machines: (result?.machines || []).map(summarizeMachine), nextCursor: result?.nextCursor || null });
      return true;
    }
    let match = path.match(new RegExp('^/v1/instabox/machines/' + MACHINE_PATH + '$'));
    if (request.method === 'GET' && match) {
      send(response, 200, { machine: summarizeMachine(await instabox.getMachine(match[1])) });
      return true;
    }
    if (request.method === 'POST' && path === '/v1/instabox/devices') {
      const input = await readJson(request);
      // Free-plan sessions are two hours at most unless a paid-plan operator raised the provider limit in config.
      const sessionSeconds = intIn(input.sessionSeconds, 60, 5 * 60 * 60, instabox.maxSessionSeconds);
      send(response, 202, await pool.provision({ ...input, sessionSeconds, providerId: 'instabox', androidVersion: '14' }));
      return true;
    }
    match = path.match(new RegExp('^/v1/instabox/devices/' + MACHINE_PATH + '/(verify|reconcile|desktop|stream)$'));
    if (!match) return false;
    const [, machineId, action] = match;
    const node = await registeredInstaBoxNode(machineId);
    if (request.method === 'POST' && action === 'reconcile') {
      send(response, 200, await pool.reconcile('instabox', machineId));
      return true;
    }
    if (request.method === 'POST' && action === 'verify') {
      const input = await readJson(request);
      send(response, 200, await pool.verify('instabox', machineId, {
        timeoutMs: intIn(input.timeoutMs, 1000, 300_000, 180_000), failOpen: input.failOpen === true,
      }));
      return true;
    }
    const live = node.node_state === 'ready' || node.node_state === 'busy';
    if (request.method === 'POST' && action === 'desktop') {
      const input = await readJson(request);
      if (input.action === 'start') {
        if (!live) throw Object.assign(new Error('Device is not ready.'), { status: 409, code: 'DEVICE_NOT_READY' });
        return send(response, 200, await instabox.desktopStart(machineId)), true;
      }
      return send(response, 200, await instabox.desktopStatus(machineId)), true;
    }
    if (action === 'stream') {
      if (!live) throw Object.assign(new Error('Device is not ready; no stream link was created.'), { status: 409, code: 'DEVICE_NOT_READY' });
      if (request.method === 'POST') {
        const input = await readJson(request);
        // The link is a short-lived credential: returned once to the authenticated caller, never persisted or logged.
        const link = await instabox.desktopStreamUrl(machineId, { viewOnly: input.viewOnly === true, ttlSeconds: intIn(input.ttlSeconds, 60, 600, 600) });
        return send(response, 200, link), true;
      }
      if (request.method === 'DELETE') {
        await instabox.revokeStreamUrls(machineId);
        return send(response, 200, { revoked: true }), true;
      }
    }
    return false;
  }

  async function handleNredroid(request, url, response) {
    if (!nredroid) return false;
    const path = url.pathname;
    if (request.method === 'GET' && path === '/v1/nredroid/health') {
      send(response, 200, await nredroid.health());
      return true;
    }
    if (request.method === 'GET' && path === '/v1/nredroid/devices') {
      send(response, 200, await nredroid.listDevices());
      return true;
    }
    if (request.method === 'POST' && path === '/v1/nredroid/devices') {
      const input = await readJson(request);
      const sessionSeconds = intIn(input.sessionSeconds, 60, nredroid.maxSessionSeconds, nredroid.maxSessionSeconds);
      send(response, 202, await pool.provision({ ...input, sessionSeconds, providerId: 'nredroid', requiresBrowserStreaming: false }));
      return true;
    }
    const match = path.match(/^\/v1\/nredroid\/devices\/(nr_[a-f0-9-]{36})(?:\/(verify|start|pause|resume|stop|delete|stream))?$/i);
    if (!match) return false;
    const [, externalId, action] = match;
    const node = await pool.findNode('nredroid', externalId);
    if (!node) throw Object.assign(new Error('Nredroid device is not registered in GRIXDroid.'), { status: 404, code: 'NODE_NOT_REGISTERED' });
    if (request.method === 'GET' && !action) {
      send(response, 200, await nredroid.getMachine(externalId));
      return true;
    }
    if (request.method === 'POST' && action === 'verify') {
      const input = await readJson(request);
      send(response, 200, await pool.verify('nredroid', externalId, {
        timeoutMs: intIn(input.timeoutMs, 1000, 300000, 60000), failOpen: input.failOpen === true || nredroid.supportsBrowserStreaming !== true,
      }));
      return true;
    }
    if (request.method === 'POST' && ['start', 'pause', 'resume', 'stop'].includes(action)) {
      send(response, 200, await pool.lifecycle('nredroid', externalId, action));
      return true;
    }
    if (request.method === 'DELETE' && action === 'delete') {
      const result = await nredroid.delete(externalId);
      const disabled = await registry.upsertProviderNode({
        providerId: 'nredroid', externalId, label: node.label, state: 'disabled',
        sessionExpiresAt: node.session_expires_at, capabilities: node.capabilities,
        resourceSnapshot: { ...node.resource_snapshot, containerRemoved: true, persistentStoragePreserved: true },
      });
      send(response, 200, { ...result, registryNode: disabled });
      return true;
    }
    if (action === 'stream') {
      const error = new Error('Nredroid browser streaming is not integrated yet. The Android container can run, but GRIXDroid will not claim the phone is browser-ready until its stream gateway is connected and verified.');
      error.status = 503; error.code = 'NREDROID_STREAM_GATEWAY_NOT_READY';
      throw error;
    }
    return false;
  }

  const handleCustomer = createCustomerRoutes({ pool, instabox, readJson, send, intIn, allowPaidPlan: env.INSTABOX_ALLOW_PAID_PLAN === 'true' });
  const phoneWorkerRoutes = createPhoneWorkerRoutes({ env, fetchImpl, logger });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return send(response, 200, { ok: true, service: 'grixdroid-provider-pool' });
    }
    // Personal phone endpoints authenticate with the owner's Supabase session or a scoped phone/view token.
    // They must be handled before the provider-service bearer gate used by internal workers.
    if (url.pathname.startsWith('/v1/phone/')) return phoneWorkerRoutes.handle(request, url, response);
    if (!authorized(request, token)) return send(response, 401, { error: 'Unauthorized.' });

    try {
      if (request.method === 'GET' && url.pathname === '/v1/providers') {
        const [snapshots, nodes] = await Promise.all([pool.providerSnapshots(), registry.listProviders()]);
        return send(response, 200, {
          configured: snapshots.map(({ id, enabled, health, maxConcurrent, maxSessionSeconds, supportsBrowserStreaming, hostCapacity, hostKernel, hostGpu }) => ({
            id, enabled, health, maxConcurrent, maxSessionSeconds, supportsBrowserStreaming,
            ...(hostCapacity ? { hostCapacity } : {}),
            ...(hostKernel ? { hostKernel } : {}),
            ...(hostGpu !== undefined ? { hostGpu } : {}),
          })),
          nodes,
        });
      }
      if (url.pathname.startsWith('/v1/customer/instabox/') && await handleCustomer(request, url, response)) return;
      if (url.pathname.startsWith('/v1/nredroid/') && await handleNredroid(request, url, response)) return;
      if (url.pathname.startsWith('/v1/instabox/') && await handleInstaBox(request, url, response)) return;
      if (request.method === 'POST' && url.pathname === '/v1/provision') {
        const input = await readJson(request);
        const result = await pool.provision(input);
        return send(response, 202, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/failover') {
        const input = await readJson(request);
        const result = await pool.failover(input);
        return send(response, 202, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/readiness') {
        const input = await readJson(request);
        const result = await pool.markReady(input.providerId, input.externalId, input.handshake || {});
        return send(response, 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/unhealthy') {
        const input = await readJson(request);
        const result = await pool.markUnhealthy(input.providerId, input.externalId, input.reason);
        return send(response, 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/lifecycle') {
        const input = await readJson(request);
        const result = await pool.lifecycle(input.providerId, input.externalId, input.action);
        return send(response, 200, result);
      }
      if (request.method === 'POST' && url.pathname === '/v1/sweep-expired') {
        const result = await pool.sweepExpired();
        return send(response, 200, { expired: result });
      }
      return send(response, 404, { error: 'Not found.' });
    } catch (error) {
      // Log only the message and code: never the request, headers, provider bodies or stream links.
      logger.error?.('[grixdroid-provider-pool]', error.code || 'ERROR', String(error.message || '').slice(0, 300));
      const status = error.status || (error.code === 'NO_ELIGIBLE_PROVIDER' ? 409 : 400);
      // Provider error bodies are not forwarded: only the message, code and retry hints.
      return send(response, status, {
        error: error.message || 'Provider operation failed.', code: error.code || 'PROVIDER_ERROR',
        ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
        ...(error.plan ? { plan: error.plan } : {}),
      });
    }
  });

  return { server, providers, pool };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { server, providers, pool } = createProviderService();
  let expirySweepInProgress = false;
  const sweepExpiredSessions = async () => {
    if (expirySweepInProgress) return;
    expirySweepInProgress = true;
    try {
      const expired = await pool.sweepExpired();
      const stopped = expired.filter((item) => item.stopped !== false).length;
      const failed = expired.length - stopped;
      if (expired.length) console.log('GRIXDroid expiry sweep: ' + stopped + ' stopped, ' + failed + ' cleanup failures.');
    } catch (error) {
      console.error('GRIXDroid provider expiry sweep failed: ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      expirySweepInProgress = false;
    }
  };
  const maintenanceTimer = setInterval(() => { void sweepExpiredSessions(); }, 30_000);
  maintenanceTimer.unref();
  void sweepExpiredSessions();
  server.listen(PORT, HOST, () => {
    console.log('GRIXDroid provider pool listening on ' + HOST + ':' + PORT + '; configured providers: ' + providers.length);
  });
  const shutdown = () => {
    clearInterval(maintenanceTimer);
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
