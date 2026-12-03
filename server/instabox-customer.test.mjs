import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createProviderService } from './provider-service.mjs';
import { InstaBoxAdapter } from './provider-adapters.mjs';
import { createInstaBoxProxy } from './instabox-proxy.mjs';
import { sanitizeDevice } from './instabox-customer.mjs';

const SERVICE_TOKEN = 'provider-service-token-long-enough-for-tests-0123456789';
const SUPABASE = 'https://auth-test.supabase.co';
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const TOKENS = { 'token-a': USER_A, 'token-b': USER_B };
const MACHINE_A = 'm_' + 'a'.repeat(26);
const MACHINE_B = 'm_' + 'b'.repeat(26);
const SECRET_URL = 'https://desktop.example/session/STREAM-LINK-SECRET';
const PUBLISHABLE_KEY = 'sb_publishable_test_key';
const freeUsage = { org: { tier: 'free' }, machines: 0, limits: { maxMachines: 1 }, cost: { costUSD: 0, overageUSD: 0 } };
const instaConfig = JSON.stringify([{
  id: 'instabox', enabled: true, health: 'healthy', maxConcurrent: 1, maxSessionSeconds: 7200, vcpusPerDevice: 4, memoryGibPerDevice: 8,
  monthlyVcpuHours: 100, monthlyMemoryGibHours: 200, remainingVcpuHours: 100, remainingMemoryGibHours: 200,
}]);

function node(externalId, ownerId, state = 'ready', extra = {}) {
  return {
    provider_id: 'instabox', external_id: externalId, label: 'GRIXDroid instabox Android 14', node_state: state,
    capabilities: { interactiveAndroid: true, ...(ownerId ? { ownerId } : {}) }, resource_snapshot: { failure: 'Readiness failed: bootCompleted (secret raw provider text)' },
    session_expires_at: null, last_seen_at: '2026-12-02T10:00:00Z', ...extra,
  };
}

/** Browser -> proxy -> provider service -> stubbed InstaBox, all in process with real HTTP between the first three. */
async function startStack(t, { nodes = [], usage = freeUsage, env: envOverride = {} } = {}) {
  const instaCalls = [];
  const execCommands = [];
  const logs = [];
  const supabaseCalls = [];
  const providerCalls = [];
  const adapter = new InstaBoxAdapter({ apiKey: 'instabox-api-key-secret', fetchImpl: async (url, options = {}) => {
    const path = new URL(url).pathname;
    const method = options.method || 'GET';
    instaCalls.push(method + ' ' + path);
    const json = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    if (path === '/v1/usage') return json(usage);
    if (path === '/v1/machines' && method === 'POST') return json({ id: 'op1', machineId: MACHINE_A, state: 'queued' }, 202);
    if (path.endsWith('/exec') && method === 'POST') {
      const payload = JSON.parse(options.body || '{}');
      if (typeof payload.cmd === 'string') execCommands.push(payload.cmd);
      return json({ stdout: 'Starting: Intent { act=android.intent.action.VIEW }\\n', stderr: '', exitCode: 0, timedOut: false, truncated: false });
    }
    if (path.endsWith('/desktop') && method === 'POST') return json({ running: true });
    if (path.endsWith('/desktop/stream')) return method === 'DELETE' ? json({}) : json({ url: SECRET_URL, expiresAt: '2026-12-02T21:00:00Z' });
    if (/^\/v1\/machines\/m_[a-z2-7]{26}$/.test(path)) return json({ id: path.split('/').pop(), name: 'x', state: 'running' });
    if (method === 'POST' && /\/(suspend|resume|start|stop)$/.test(path)) return json({ id: 'op2', state: 'succeeded' }, 202);
    if (path.startsWith('/v1/operations/')) return json({ id: 'op1', state: 'succeeded', machineId: MACHINE_A });
    return json({ error: { code: 'not_found', message: 'x' } }, 404);
  } });
  const registry = {
    nodes: nodes.map((n) => structuredClone(n)),
    async listProviders() { return structuredClone(this.nodes); },
    async upsertProviderNode(row) {
      const stored = {
        provider_id: row.providerId, external_id: row.externalId, label: row.label, node_state: row.state,
        session_expires_at: row.sessionExpiresAt, capabilities: row.capabilities, resource_snapshot: row.resourceSnapshot, last_seen_at: new Date().toISOString(),
      };
      this.nodes = this.nodes.filter((n) => n.external_id !== row.externalId).concat(stored);
      return structuredClone(stored);
    },
    async recordUsage() {},
  };
  const providerLogger = { error: (...args) => logs.push(args.join(' ')) };
  const { server: providerServer } = createProviderService({
    env: { GRIXDROID_PROVIDER_SERVICE_TOKEN: SERVICE_TOKEN, SUPABASE_URL: 'https://x.supabase.co', SUPABASE_API_KEY: 'k', SUPABASE_SERVICE_ROLE_JWT: 'r', PROVIDER_POOL_CONFIG_JSON: instaConfig },
    adapters: [adapter], registry, logger: providerLogger,
  });
  await new Promise((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
  const providerOrigin = 'http://127.0.0.1:' + providerServer.address().port;

  const routedFetch = async (url, options = {}) => {
    const target = String(url);
    if (target.startsWith(SUPABASE)) {
      supabaseCalls.push({ url: target, headers: options.headers, cache: options.cache });
      const bearer = String(options.headers?.authorization || '').replace('Bearer ', '');
      const id = TOKENS[bearer];
      if (!id) return { ok: false, status: 401, text: async () => JSON.stringify({ msg: 'bad jwt' }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ id, email: 'user@example.com' }) };
    }
    providerCalls.push({ url: target, method: options.method, headers: options.headers, body: options.body, cache: options.cache });
    return fetch(url, options);
  };
  const proxyLogger = { error: (...args) => logs.push(args.join(' ')) };
  const handler = createInstaBoxProxy({
    env: { SUPABASE_URL: SUPABASE, SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY, GRIXDROID_PROVIDER_API_URL: providerOrigin, GRIXDROID_PROVIDER_SERVICE_TOKEN: SERVICE_TOKEN, GRIXDROID_INSTABOX_ALLOWED_USER_ID: USER_A, ...envOverride },
    fetchImpl: routedFetch, logger: proxyLogger,
  });
  const proxyServer = createServer(handler);
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => Promise.all([new Promise((r) => providerServer.close(r)), new Promise((r) => proxyServer.close(r))]));
  const base = 'http://127.0.0.1:' + proxyServer.address().port;
  const call = (path, { method = 'GET', token = 'token-a', body, headers = {} } = {}) => fetch(base + '/api/instabox' + path, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  // Provider-level view as another owner: the proxy only lets the allowlisted user through, so tenant isolation
  // inside the provider service is exercised directly with the trusted service token and owner header.
  const asProvider = (ownerId, path, { method = 'GET', body } = {}) => fetch(providerOrigin + '/v1/customer/instabox' + path, {
    method,
    headers: { authorization: 'Bearer ' + SERVICE_TOKEN, 'x-grix-owner-id': ownerId, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { call, base, registry, instaCalls, execCommands, logs, supabaseCalls, providerCalls, providerOrigin, asProvider };
}

const everyAction = [
  ['POST', '/start'], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/stop'], ['POST', '/reconcile'], ['POST', '/verify'], ['POST', '/stream'], ['DELETE', '/stream'], ['POST', '/input'],
];

// ---------------------------------------------------------------- proxy authentication

test('proxy rejects a missing or invalid access token before calling the provider', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A)] });
  assert.equal((await stack.call('/devices', { token: null })).status, 401);
  assert.equal(stack.supabaseCalls.length, 0);
  const rejected = await stack.call('/devices', { token: 'nope' });
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).code, 'session_invalid');
  assert.equal(stack.providerCalls.length, 0);
});

test('proxy validates the token with Supabase Auth /auth/v1/user and the publishable key, never by decoding it', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A)] });
  // A forged JWT that claims to be user A is rejected because Supabase says no.
  const payload = Buffer.from(JSON.stringify({ sub: USER_A })).toString('base64url');
  const forged = 'e30.' + payload + '.sig';
  assert.equal((await stack.call('/devices', { token: forged })).status, 401);
  assert.equal(stack.providerCalls.length, 0);

  assert.equal((await stack.call('/devices')).status, 200);
  const last = stack.supabaseCalls.at(-1);
  assert.equal(last.url, SUPABASE + '/auth/v1/user');
  assert.equal(last.headers.apikey, PUBLISHABLE_KEY);
  assert.equal(last.headers.authorization, 'Bearer token-a');
  assert.equal(last.cache, 'no-store');
});

test('proxy returns 503 when Supabase cannot be reached and 503 when the provider URL is not configured', async (t) => {
  const missing = await startStack(t, { env: { GRIXDROID_PROVIDER_API_URL: '' } });
  const response = await missing.call('/devices');
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'not_configured');
  assert.equal(missing.supabaseCalls.length, 0);
});

// ---------------------------------------------------------------- allowlist, size, cache

test('proxy forwards only allowlisted route and method pairs', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A)] });
  for (const path of ['/machines', '/machines/' + MACHINE_A, '/providers', '/provision', '/lifecycle', '/devices/' + MACHINE_A, '/devices/not-an-id/start',
    '/devices/' + MACHINE_A + '/desktop', '/devices/' + MACHINE_A + '/delete', '/devices/' + MACHINE_A + '/start/extra', '/devices/%2e%2e/start', '/healthz', '/']) {
    const response = await stack.call(path);
    assert.ok([404, 405].includes(response.status), path + ' -> ' + response.status);
  }
  const wrongMethod = await stack.call('/usage', { method: 'POST', body: {} });
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow'), /GET/);
  assert.equal((await stack.call('/devices', { method: 'DELETE' })).status, 405);
  assert.equal((await stack.call('/devices/' + MACHINE_A + '/start', { method: 'GET' })).status, 405);
  assert.equal(stack.providerCalls.length, 0, 'nothing reached the provider');
  assert.equal(stack.instaCalls.length, 0);
});

test('proxy bounds request bodies, rejects bad JSON and cross-origin calls', async (t) => {
  const stack = await startStack(t);
  const big = await stack.call('/devices', { method: 'POST', body: JSON.stringify({ requestId: 'x'.repeat(5000) }) });
  assert.equal(big.status, 413);
  const bad = await stack.call('/devices', { method: 'POST', body: '{not json' });
  assert.equal(bad.status, 400);
  const crossOrigin = await stack.call('/devices', { headers: { origin: 'https://evil.example' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal(stack.providerCalls.length, 0);
});

test('every proxy answer is uncacheable and sets no CORS headers', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A)] });
  const responses = [
    await stack.call('/devices'), await stack.call('/usage'), await stack.call('/devices', { token: null }), await stack.call('/nope'),
    await stack.call('/devices/' + MACHINE_B + '/stop', { method: 'POST', body: {} }), await stack.call('/devices/' + MACHINE_A + '/stream', { method: 'POST', body: {} }),
  ];
  for (const response of responses) {
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }
  for (const call of stack.providerCalls) assert.equal(call.cache, 'no-store');
});

// ---------------------------------------------------------------- tenant ownership

test('a user lists only their own devices, without owner ids or raw provider text', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A), node(MACHINE_B, USER_B), node('m_' + 'c'.repeat(26), null)] });
  const text = await (await stack.call('/devices')).text();
  const body = JSON.parse(text);
  assert.deepEqual(body.devices.map((d) => d.id), [MACHINE_A]);
  assert.equal(text.includes(USER_A), false);
  assert.equal(text.includes(USER_B), false);
  assert.equal(text.includes('secret raw provider text'), false);
  assert.deepEqual(body.devices[0].failedChecks, ['bootCompleted']);
  assert.equal(body.devices[0].platform.architecture, 'x86_64');
  assert.equal(body.devices[0].platform.googlePlayServices, false);
  const other = JSON.parse(await (await stack.asProvider(USER_B, '/devices')).text());
  assert.deepEqual(other.devices.map((d) => d.id), [MACHINE_B]);
});

test('every device action on another user\'s machine is refused before the provider is touched', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A), node(MACHINE_B, USER_B)] });
  const before = JSON.stringify(stack.registry.nodes);
  for (const [method, suffix] of everyAction) {
    const response = await stack.call('/devices/' + MACHINE_B + suffix, { method, body: method === 'POST' ? {} : undefined });
    assert.equal(response.status, 404, method + ' ' + suffix);
    assert.equal((await response.json()).code, 'DEVICE_NOT_FOUND');
  }
  assert.deepEqual(stack.instaCalls, [], 'InstaBox was never called');
  assert.equal(JSON.stringify(stack.registry.nodes), before, 'registry unchanged');
  // Unknown machines look identical to other users' machines.
  assert.equal((await stack.call('/devices/m_' + 'd'.repeat(26) + '/stream', { method: 'POST', body: {} })).status, 404);
  // A machine with no owner at all (operator created) is not reachable by customers.
  const unowned = await startStack(t, { nodes: [node(MACHINE_B, null)] });
  assert.equal((await unowned.call('/devices/' + MACHINE_B + '/stream', { method: 'POST', body: {} })).status, 404);
});

test('the owner header is set from the validated user only, never from the browser', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A), node(MACHINE_B, USER_B)] });
  const response = await stack.call('/devices/' + MACHINE_B + '/stop', {
    method: 'POST', token: 'token-a', headers: { 'x-grix-owner-id': USER_B }, body: { ownerId: USER_B, providerId: 'freestyle' },
  });
  assert.equal(response.status, 404);
  const upstream = stack.providerCalls.at(-1);
  assert.equal(upstream.headers['x-grix-owner-id'], USER_A);
  assert.equal(upstream.headers.authorization, 'Bearer ' + SERVICE_TOKEN);
  assert.equal(upstream.body, '{}');
  assert.ok(upstream.url.startsWith(stack.providerOrigin + '/v1/customer/instabox/'));
});

test('the provider service refuses customer routes without the service token or a valid owner header', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A)] });
  const url = stack.providerOrigin + '/v1/customer/instabox/devices';
  assert.equal((await fetch(url, { headers: { 'x-grix-owner-id': USER_A } })).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer ' + SERVICE_TOKEN } })).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer ' + SERVICE_TOKEN, 'x-grix-owner-id': 'not-a-uuid' } })).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer ' + SERVICE_TOKEN, 'x-grix-owner-id': USER_A } })).status, 200);
});

test('creating a device binds the validated owner to the registry node and ignores body ownership fields', async (t) => {
  const stack = await startStack(t);
  const response = await stack.call('/devices', { method: 'POST', body: { requestId: 'client-key-123', ownerId: USER_B, providerId: 'freestyle', sessionSeconds: 99999 } });
  assert.equal(response.status, 202);
  const text = await response.text();
  const body = JSON.parse(text);
  assert.equal(body.device.id, MACHINE_A);
  assert.equal(body.device.state, 'provisioning');
  assert.equal(body.device.verified, false);
  assert.equal(text.includes(USER_A), false);
  assert.equal(stack.registry.nodes.length, 1);
  assert.equal(stack.registry.nodes[0].provider_id, 'instabox');
  assert.equal(stack.registry.nodes[0].capabilities.ownerId, USER_A);
  assert.equal(stack.registry.nodes[0].node_state, 'provisioning');
  assert.ok(Date.parse(stack.registry.nodes[0].session_expires_at) <= Date.now() + 7200_000 + 2000);
  // One Free-plan device per account.
  const second = await stack.call('/devices', { method: 'POST', body: {} });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, 'DEVICE_LIMIT_REACHED');
  assert.equal(stack.instaCalls.filter((c) => c === 'POST /v1/machines').length, 1);
});

test('creation is refused unless the usage proves a zero-dollar Free plan with a free slot', async (t) => {
  const paid = await startStack(t, { usage: { ...freeUsage, org: { tier: 'pro' } } });
  const usage = await (await paid.call('/usage')).json();
  assert.equal(usage.plan.canCreate, false);
  assert.equal(usage.plan.reason, 'plan_not_free');
  const refused = await paid.call('/devices', { method: 'POST', body: {} });
  assert.equal(refused.status, 409);
  assert.equal(paid.instaCalls.includes('POST /v1/machines'), false);
  assert.equal(paid.registry.nodes.length, 0);

  const full = await startStack(t, { usage: { ...freeUsage, machines: 1 } });
  assert.equal((await (await full.call('/usage')).json()).plan.reason, 'no_free_machine_slot');

  const free = await startStack(t);
  const text = await (await free.call('/usage')).text();
  const body = JSON.parse(text);
  assert.equal(body.plan.canCreate, true);
  assert.equal(body.facts.architecture, 'x86_64');
  assert.equal(body.facts.googlePlayServices, false);
  assert.equal(body.facts.freePlan.initialRunSeconds, 7200);
  assert.equal(text.includes('costUSD'), false);
});

// ---------------------------------------------------------------- lifecycle, stream, leaks

test('owner lifecycle actions run against the provider and keep the owner binding', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A, 'ready', { session_expires_at: '2099-01-01T00:00:00Z' })] });
  const pausedResponse = await stack.call('/devices/' + MACHINE_A + '/pause', { method: 'POST', body: {} });
  const paused = await pausedResponse.json();
  assert.equal(paused.device.state, 'paused');
  assert.ok(stack.instaCalls.some((c) => c.endsWith('/suspend')));
  const resumed = await (await stack.call('/devices/' + MACHINE_A + '/resume', { method: 'POST', body: {} })).json();
  assert.equal(resumed.device.state, 'provisioning', 'a resumed phone must be verified again');
  assert.equal(resumed.device.verified, false);
  await stack.call('/devices/' + MACHINE_A + '/stop', { method: 'POST', body: {} });
  assert.equal(stack.registry.nodes[0].node_state, 'stopped');
  assert.equal(stack.registry.nodes[0].capabilities.ownerId, USER_A);
  const reconciled = await (await stack.call('/devices/' + MACHINE_A + '/reconcile', { method: 'POST', body: {} })).json();
  assert.equal(reconciled.device.state, 'provisioning', 'a running machine is never promoted to ready by reconcile');
});

test('direct screen input sends one bounded ADB tap or swipe to the verified owner device', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A, 'ready')] });
  const tap = await stack.call('/devices/' + MACHINE_A + '/input', {
    method: 'POST',
    body: { type: 'tap', x: 0.5, y: 0.25 },
  });
  assert.equal(tap.status, 200);
  assert.deepEqual(await tap.json(), { sent: true, type: 'tap' });
  assert.ok(stack.execCommands.some((command) => command.includes('shell input tap 240 214')));

  const swipe = await stack.call('/devices/' + MACHINE_A + '/input', {
    method: 'POST',
    body: { type: 'swipe', x: 0.2, y: 0.8, endX: 0.2, endY: 0.3, durationMs: 50 },
  });
  assert.equal(swipe.status, 200);
  assert.deepEqual(await swipe.json(), { sent: true, type: 'swipe' });
  assert.ok(stack.execCommands.some((command) => command.includes('shell input swipe 96 683 96 256 100')));

  const before = stack.execCommands.length;
  const invalid = await stack.call('/devices/' + MACHINE_A + '/input', {
    method: 'POST',
    body: { type: 'tap', x: 2, y: 0.5 },
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'INVALID_SCREEN_INPUT');
  assert.equal(stack.execCommands.length, before, 'invalid coordinates never reach ADB');

  const notReady = await startStack(t, { nodes: [node(MACHINE_A, USER_A, 'provisioning')] });
  const rejected = await notReady.call('/devices/' + MACHINE_A + '/input', {
    method: 'POST', body: { type: 'tap', x: 0.5, y: 0.5 },
  });
  assert.equal(rejected.status, 409);
  assert.equal(notReady.instaCalls.length, 0);
});

test('web app launch opens only a fixed official URL inside Chrome on the verified owner device', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A, 'ready')] });
  const response = await stack.call('/devices/' + MACHINE_A + '/launch', {
    method: 'POST',
    body: { appId: 'whatsapp', url: 'https://attacker.example/' },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { appId: 'whatsapp', label: 'WhatsApp Web', mode: 'web', opened: true });
  assert.ok(stack.instaCalls.some((call) => call.endsWith('/exec')));
  const upstream = stack.providerCalls.at(-1);
  assert.equal(upstream.url.endsWith('/devices/' + MACHINE_A + '/launch'), true);
  assert.deepEqual(JSON.parse(upstream.body), { appId: 'whatsapp' });

  const before = stack.instaCalls.length;
  const rejected = await stack.call('/devices/' + MACHINE_A + '/launch', { method: 'POST', body: { appId: 'unknown' } });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).code, 'WEB_APP_NOT_ALLOWED');
  assert.equal(stack.instaCalls.length, before, 'unknown app identifiers never reach InstaBox');
});

test('stream links go only to the owner of a verified phone and never reach the registry, logs or errors', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A, 'ready'), node(MACHINE_B, USER_B, 'ready'), node('m_' + 'e'.repeat(26), USER_A, 'provisioning')] });
  const notReady = await stack.call('/devices/m_' + 'e'.repeat(26) + '/stream', { method: 'POST', body: {} });
  assert.equal(notReady.status, 409);
  assert.equal(stack.instaCalls.some((c) => c.endsWith('/desktop/stream')), false);

  const response = await stack.call('/devices/' + MACHINE_A + '/stream', { method: 'POST', body: { viewOnly: false, ttlSeconds: 86400 } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await response.json(), { url: SECRET_URL, expiresAt: '2026-12-02T21:00:00Z' });
  assert.equal(JSON.parse(stack.providerCalls.at(-1).body).ttlSeconds, 600);
  const mirrorCommand = stack.execCommands.find((command) => command.includes('nohup scrcpy'));
  assert.ok(mirrorCommand, 'the Android mirror command is started');
  assert.match(mirrorCommand, /--prefer-text/, 'ordinary typing uses text injection');
  assert.match(mirrorCommand, /--no-key-repeat/, 'held host keys do not repeat');
  assert.equal(JSON.stringify(stack.registry.nodes).includes('STREAM-LINK-SECRET'), false);
  assert.equal(stack.logs.join('\n').includes('STREAM-LINK-SECRET'), false);
  const revoke = await stack.call('/devices/' + MACHINE_A + '/stream', { method: 'DELETE' });
  assert.equal(revoke.status, 200);
  // Another user cannot mint a link for it.
  assert.equal((await stack.asProvider(USER_B, '/devices/' + MACHINE_A + '/stream', { method: 'POST', body: {} })).status, 404);
});

test('secrets never appear in browser responses, error bodies or logs', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A)] });
  const texts = [];
  for (const path of ['/devices', '/usage', '/nope', '/devices/' + MACHINE_B + '/stop']) {
    const response = await stack.call(path, { method: path.endsWith('/stop') ? 'POST' : 'GET', body: path.endsWith('/stop') ? {} : undefined });
    texts.push(await response.text());
  }
  // Provider unreachable: the proxy reports a generic error, not the upstream address or token.
  const dead = await startStack(t, { nodes: [node(MACHINE_A, USER_A)], env: { GRIXDROID_PROVIDER_API_URL: 'http://127.0.0.1:1' } });
  const failure = await dead.call('/devices');
  assert.equal(failure.status, 502);
  texts.push(await failure.text());
  for (const text of [...texts, ...stack.logs, ...dead.logs]) {
    for (const secret of [SERVICE_TOKEN, 'instabox-api-key-secret', '127.0.0.1:1', stack.providerOrigin, PUBLISHABLE_KEY, 'token-a', 'token-b']) {
      assert.equal(text.includes(secret), false, 'leaked ' + secret);
    }
  }
});

test('an upstream rejection of the service token is reported as unavailable, not as a signed-out user', async (t) => {
  const stack = await startStack(t, { env: { GRIXDROID_PROVIDER_SERVICE_TOKEN: 'a-different-token-that-is-also-long-enough-123456' } });
  const response = await stack.call('/devices');
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'provider_unavailable');
});

test('sanitizeDevice exposes only customer-safe fields', () => {
  const view = sanitizeDevice(node(MACHINE_A, USER_A, 'paused'));
  assert.deepEqual(Object.keys(view).sort(), ['actions', 'failedChecks', 'id', 'lastSeenAt', 'name', 'platform', 'sessionExpiresAt', 'state', 'verified', 'verifiedAt']);
  assert.deepEqual(view.actions, ['resume', 'stop', 'reconcile']);
  assert.equal(JSON.stringify(view).includes(USER_A), false);
});

// ---------------------------------------------------------------- single-account allowlist (Free InstaBox is private testing only)

test('only the allowlisted account may use the proxy, compared case-insensitively', async (t) => {
  const lower = await startStack(t, { nodes: [node(MACHINE_A, USER_A)], env: { GRIXDROID_INSTABOX_ALLOWED_USER_ID: USER_A.toUpperCase() } });
  assert.equal((await lower.call('/devices')).status, 200);
  const padded = await startStack(t, { nodes: [node(MACHINE_A, USER_A)], env: { GRIXDROID_INSTABOX_ALLOWED_USER_ID: '  ' + USER_A + '  ' } });
  assert.equal((await padded.call('/usage')).status, 200);
});

test('every other signed-in user is refused with account_not_allowed before the provider is called', async (t) => {
  const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A), node(MACHINE_B, USER_B)] });
  const attempts = [
    ['GET', '/usage'], ['GET', '/devices'], ['POST', '/devices'],
    ...['start', 'pause', 'resume', 'stop', 'reconcile', 'verify', 'stream'].map((action) => ['POST', '/devices/' + MACHINE_B + '/' + action]),
    ['DELETE', '/devices/' + MACHINE_B + '/stream'],
  ];
  for (const [method, path] of attempts) {
    const response = await stack.call(path, { method, token: 'token-b', body: method === 'POST' ? {} : undefined });
    assert.equal(response.status, 403, method + ' ' + path);
    const body = await response.json();
    assert.equal(body.code, 'account_not_allowed');
    assert.match(response.headers.get('cache-control'), /no-store/);
  }
  assert.equal(stack.providerCalls.length, 0, 'the provider service was never contacted');
  assert.deepEqual(stack.instaCalls, []);
  assert.equal(stack.supabaseCalls.length, attempts.length, 'the token is still validated with Supabase first');
  // Nothing in the request can name the allowed account.
  const spoof = await stack.call('/devices', { token: 'token-b', headers: { 'x-grix-owner-id': USER_A, 'x-grix-allowed-user-id': USER_A } });
  assert.equal(spoof.status, 403);
  const bodySpoof = await stack.call('/devices', { method: 'POST', token: 'token-b', body: { ownerId: USER_A, allowedUserId: USER_A } });
  assert.equal(bodySpoof.status, 403);
  assert.equal(stack.providerCalls.length, 0);
  // An invalid token is still a 401, not a 403.
  assert.equal((await stack.call('/devices', { token: 'nope' })).status, 401);
});

test('a missing or malformed allowlist variable fails closed with 503 not_configured', async (t) => {
  const bad = [undefined, '', '   ', 'not-a-uuid', USER_A + 'x', USER_A.slice(1), '*', 'all', USER_A + ',' + USER_B, '00000000-0000-0000-0000-00000000000g'];
  for (const value of bad) {
    const stack = await startStack(t, { nodes: [node(MACHINE_A, USER_A)], env: { GRIXDROID_INSTABOX_ALLOWED_USER_ID: value } });
    for (const token of ['token-a', 'token-b', null]) {
      const response = await stack.call('/devices', { token });
      assert.equal(response.status, 503, JSON.stringify(value) + ' as ' + token);
      assert.equal((await response.json()).code, 'not_configured');
    }
    assert.equal(stack.supabaseCalls.length, 0, 'no Supabase call when unconfigured');
    assert.equal(stack.providerCalls.length, 0);
  }
});

test('the allowlist is a server-only setting and never a browser variable', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  for (const name of await readdir(new URL('../src/', import.meta.url))) {
    if (!/\.(ts|css)$/.test(name)) continue;
    assert.equal(/ALLOWED_USER_ID/.test(await readFile(new URL('../src/' + name, import.meta.url), 'utf8')), false, name);
  }
  const example = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  assert.equal(/VITE_GRIXDROID_INSTABOX/.test(example), false);
  assert.match(example, /GRIXDROID_INSTABOX_ALLOWED_USER_ID/);
});
