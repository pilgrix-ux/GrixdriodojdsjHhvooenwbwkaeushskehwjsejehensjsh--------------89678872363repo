import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProviderAdapters } from './provider-adapters.mjs';
import { DistributedProviderPool } from './provider-pool.mjs';
import { ProviderRegistry } from './provider-registry.mjs';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY_BYTES = 64 * 1024;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(name + ' is required.');
  return value;
}

function parseProviderConfig(raw = process.env.PROVIDER_POOL_CONFIG_JSON || '[]') {
  const providers = JSON.parse(raw);
  if (!Array.isArray(providers)) throw new Error('PROVIDER_POOL_CONFIG_JSON must be a JSON array.');
  const ids = new Set();
  for (const p of providers) {
    if (!p || !['freestyle', 'instabox'].includes(p.id)) throw new Error('Only freestyle and instabox can be enabled for interactive Android.');
    if (ids.has(p.id)) throw new Error('Duplicate provider configuration: ' + p.id);
    ids.add(p.id);
    for (const key of ['maxConcurrent', 'maxSessionSeconds', 'vcpusPerDevice', 'memoryGibPerDevice', 'monthlyVcpuHours', 'monthlyMemoryGibHours', 'remainingVcpuHours', 'remainingMemoryGibHours']) {
      if (!Number.isFinite(Number(p[key])) || Number(p[key]) < 0) throw new Error('Provider ' + p.id + ' requires a non-negative numeric ' + key + '.');
    }
    if (p.enabled && p.health !== 'healthy') throw new Error('Enabled provider ' + p.id + ' must explicitly have health="healthy".');
    if (p.enabled && p.id === 'freestyle' && !process.env.FREESTYLE_ANDROID_SNAPSHOT_ID) {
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

export function createProviderService({ env = process.env, logger = console } = {}) {
  const token = env.GRIXDROID_PROVIDER_SERVICE_TOKEN;
  if (!token || token.length < 32) throw new Error('GRIXDROID_PROVIDER_SERVICE_TOKEN must be set to a random value of at least 32 characters.');
  if (!env.SUPABASE_URL || !env.SUPABASE_API_KEY || !env.SUPABASE_SERVICE_ROLE_JWT) {
    throw new Error('SUPABASE_URL, SUPABASE_API_KEY and SUPABASE_SERVICE_ROLE_JWT are required.');
  }
  const providers = parseProviderConfig(env.PROVIDER_POOL_CONFIG_JSON || '[]');
  const registry = new ProviderRegistry({
    url: env.SUPABASE_URL,
    apiKey: env.SUPABASE_API_KEY,
    serviceRoleJwt: env.SUPABASE_SERVICE_ROLE_JWT,
  });
  const adapters = createProviderAdapters();
  const pool = new DistributedProviderPool({
    adapters,
    registry,
    providerSnapshots: async () => providers,
  });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return send(response, 200, { ok: true, service: 'grixdroid-provider-pool' });
    }
    if (!authorized(request, token)) return send(response, 401, { error: 'Unauthorized.' });

    try {
      if (request.method === 'GET' && url.pathname === '/v1/providers') {
        const nodes = await registry.listProviders();
        return send(response, 200, {
          configured: providers.map(({ id, enabled, health, maxConcurrent, maxSessionSeconds }) => ({ id, enabled, health, maxConcurrent, maxSessionSeconds })),
          nodes,
        });
      }
      if (request.method === 'POST' && url.pathname === '/v1/provision') {
        const input = await readJson(request);
        const result = await pool.provision(input);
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
      logger.error?.('[grixdroid-provider-pool]', error);
      const status = error.status || (error.code === 'NO_ELIGIBLE_PROVIDER' ? 409 : 400);
      return send(response, status, { error: error.message || 'Provider operation failed.', code: error.code || 'PROVIDER_ERROR' });
    }
  });

  return { server, providers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { server, providers } = createProviderService();
  server.listen(PORT, HOST, () => {
    console.log('GRIXDroid provider pool listening on ' + HOST + ':' + PORT + '; configured providers: ' + providers.length);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
