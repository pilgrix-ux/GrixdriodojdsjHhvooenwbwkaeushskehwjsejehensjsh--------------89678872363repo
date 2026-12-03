import test from 'node:test';
import assert from 'node:assert/strict';
import { createProviderService } from './provider-service.mjs';

const env = {
  GRIXDROID_PROVIDER_SERVICE_TOKEN: 'test-token-that-is-long-enough-to-pass-32-chars',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_API_KEY: 'test-anon-key',
  SUPABASE_SERVICE_ROLE_JWT: 'test-service-role',
  PROVIDER_POOL_CONFIG_JSON: '[]',
};

test('provider service exposes only a minimal health endpoint without auth', async (t) => {
  const { server } = createProviderService({ env, logger: { error() {} } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const base = 'http://127.0.0.1:' + address.port;

  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'grixdroid-provider-pool' });

  const protectedResponse = await fetch(base + '/v1/providers');
  assert.equal(protectedResponse.status, 401);
});

// ---- InstaBox routes (mocked provider and registry; nothing leaves the process) ----
import { InstaBoxAdapter } from './provider-adapters.mjs';
import { parseProviderConfig } from './provider-service.mjs';

const ID = 'm_' + 'c'.repeat(26);
const SECRET_URL = 'https://dash.example/desktop/' + ID + '#token=SHORT-LIVED-SECRET';
const auth = { authorization: 'Bearer ' + env.GRIXDROID_PROVIDER_SERVICE_TOKEN };
const freeUsage = { org: { tier: 'free' }, machines: 0, limits: { maxMachines: 1, unlimited: [] }, cost: { costUSD: 0, overageUSD: 0 } };
const instaConfig = JSON.stringify([{
  id: 'instabox', enabled: true, health: 'healthy', maxConcurrent: 1, maxSessionSeconds: 7200, vcpusPerDevice: 4, memoryGibPerDevice: 8,
  monthlyVcpuHours: 100, monthlyMemoryGibHours: 200, remainingVcpuHours: 100, remainingMemoryGibHours: 200,
}]);

async function startInstaBoxService(t, { nodes = [], usage = freeUsage } = {}) {
  const calls = [];
  const logs = [];
  const adapter = new InstaBoxAdapter({ apiKey: 'k', fetchImpl: async (url, options = {}) => {
    const path = new URL(url).pathname;
    const method = options.method || 'GET';
    calls.push(method + ' ' + path);
    const json = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    if (path === '/v1/usage') return json(usage);
    if (path === '/v1/templates') return json({ templates: [{ id: 'android', name: 'Android 14', default: true, androidVersion: '14' }] });
    if (path === '/v1/machines' && method === 'GET') return json({ machines: [{ id: ID, name: 'phone', state: 'running', envNames: ['TOPSECRET'] }], nextCursor: null });
    if (path === '/v1/machines') return json({ id: 'op1', machineId: ID, state: 'queued' }, 202);
    if (path === '/v1/machines/' + ID) return json({ id: ID, name: 'phone', state: 'running', runtime: { ready: true } });
    if (path.endsWith('/desktop/stream')) return method === 'DELETE' ? json({}) : json({ url: SECRET_URL, expiresAt: '2026-12-02T21:00:00Z' });
    if (path.endsWith('/desktop')) return json({ installed: true, running: true });
    return json({ error: { code: 'not_found', message: 'x' } }, 404);
  } });
  const registry = {
    nodes: [...nodes],
    async listProviders() { return this.nodes; },
    async upsertProviderNode(row) {
      const node = { provider_id: row.providerId, external_id: row.externalId, label: row.label, node_state: row.state, session_expires_at: row.sessionExpiresAt, capabilities: row.capabilities, resource_snapshot: row.resourceSnapshot };
      this.nodes = this.nodes.filter((n) => n.external_id !== row.externalId).concat(node);
      return node;
    },
    async recordUsage() {},
  };
  const { server } = createProviderService({ env: { ...env, PROVIDER_POOL_CONFIG_JSON: instaConfig }, adapters: [adapter], registry, logger: { error: (...args) => logs.push(args.join(' ')) } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (path, method = 'GET', body) => fetch(base + path, { method, headers: { ...auth, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { call, calls, registry, logs, base };
}

const readyNode = { provider_id: 'instabox', external_id: ID, label: 'x', node_state: 'ready', capabilities: {}, resource_snapshot: {}, session_expires_at: null };

test('InstaBox read routes need the service token and expose only sanitized fields', async (t) => {
  const svc = await startInstaBoxService(t);
  assert.equal((await fetch(svc.base + '/v1/instabox/usage')).status, 401);
  const usage = await (await svc.call('/v1/instabox/usage')).json();
  assert.equal(usage.plan.canCreateWithoutSpend, true);
  assert.equal(usage.facts.architecture, 'x86_64');
  assert.equal(usage.facts.googlePlayServices, false);
  const listText = await (await svc.call('/v1/instabox/machines')).text();
  assert.equal(listText.includes('TOPSECRET'), false);
  assert.equal(JSON.parse(listText).machines[0].id, ID);
  assert.equal((await svc.call('/v1/instabox/machines/' + ID)).status, 200);
  assert.equal((await svc.call('/v1/instabox/machines/not-an-id')).status, 404);
});

test('InstaBox templates route returns safe template identifiers', async (t) => {
  const svc = await startInstaBoxService(t);
  const response = await svc.call('/v1/instabox/templates');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { templates: [{ id: 'android', name: 'Android 14', default: true, androidVersion: '14' }] });
});

test('InstaBox provisioning registers a provisioning node (never ready) and refuses when the plan is not free', async (t) => {
  const svc = await startInstaBoxService(t);
  const response = await svc.call('/v1/instabox/devices', 'POST', { requestId: 'req-1' });
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.externalId, ID);
  assert.equal(body.state, 'provisioning');
  assert.equal(svc.registry.nodes[0].node_state, 'provisioning');
  assert.ok(Date.parse(body.sessionExpiresAt) <= Date.now() + 7200 * 1000 + 1000);

  const paid = await startInstaBoxService(t, { usage: { ...freeUsage, org: { tier: 'pro' } } });
  const refused = await paid.call('/v1/instabox/devices', 'POST', { requestId: 'req-2' });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'INSTABOX_NOT_FREE_SLOT');
  assert.equal(paid.calls.includes('POST /v1/machines'), false);
  assert.equal(paid.registry.nodes.length, 0);
});

test('stream links are returned once, only for ready registered devices, and are never logged or stored', async (t) => {
  const unregistered = await startInstaBoxService(t);
  assert.equal((await unregistered.call('/v1/instabox/devices/' + ID + '/stream', 'POST', {})).status, 404);

  const notReady = await startInstaBoxService(t, { nodes: [{ ...readyNode, node_state: 'provisioning' }] });
  assert.equal((await notReady.call('/v1/instabox/devices/' + ID + '/stream', 'POST', {})).status, 409);
  assert.equal(notReady.calls.some((c) => c.endsWith('/desktop/stream')), false);

  const svc = await startInstaBoxService(t, { nodes: [readyNode] });
  const response = await svc.call('/v1/instabox/devices/' + ID + '/stream', 'POST', { ttlSeconds: 99999 });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).url, SECRET_URL);
  assert.equal(JSON.stringify(svc.registry.nodes).includes('SHORT-LIVED-SECRET'), false);
  assert.equal(svc.logs.join('\n').includes('SHORT-LIVED-SECRET'), false);
  assert.equal((await svc.call('/v1/instabox/devices/' + ID + '/stream', 'DELETE')).status, 200);
});

test('InstaBox device verify route runs readiness and refuses unknown devices', async (t) => {
  const svc = await startInstaBoxService(t, { nodes: [{ ...readyNode, node_state: 'provisioning' }] });
  // The stub provider has no Android behind exec, so readiness must fail closed within the requested timeout.
  const response = await svc.call('/v1/instabox/devices/' + ID + '/verify', 'POST', { timeoutMs: 1000, failOpen: true });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ready, false);
  assert.ok(body.failed.includes('bootCompleted'));
  assert.equal(svc.registry.nodes[0].node_state, 'provisioning');
}, { timeout: 30000 });

test('InstaBox free-plan limits are enforced in provider configuration', () => {
  const base = JSON.parse(instaConfig)[0];
  const parse = (override, e = {}) => parseProviderConfig(JSON.stringify([{ ...base, ...override }]), e);
  assert.doesNotThrow(() => parse({}));
  assert.throws(() => parse({ maxConcurrent: 2 }), /Free plan/);
  assert.throws(() => parse({ maxSessionSeconds: 28800 }), /7200/);
  assert.doesNotThrow(() => parse({ maxConcurrent: 5, maxSessionSeconds: 28800 }, { INSTABOX_ALLOW_PAID_PLAN: 'true' }));
  assert.throws(() => parse({ health: 'unknown' }), /healthy/);
});

test('provider service accepts a server-only Supabase secret key without a legacy service-role JWT', () => {
  const registry = {
    async listProviders() { return []; },
    async upsertProviderNode() {},
    async recordUsage() {},
  };
  assert.doesNotThrow(() => createProviderService({
    env: {
      ...env,
      SUPABASE_API_KEY: 'sb_secret_test_server_key',
      SUPABASE_SERVICE_ROLE_JWT: '',
    },
    registry,
    adapters: [],
    logger: { error() {} },
  }));
});
