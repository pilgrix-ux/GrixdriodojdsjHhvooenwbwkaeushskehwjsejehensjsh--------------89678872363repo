import test from 'node:test';
import assert from 'node:assert/strict';
import { FreestyleAdapter, InstaBoxAdapter, GratisVpsAgentAdapter, GitHubEmulyAdapter, NredroidAgentAdapter } from './provider-adapters.mjs';

function fakeFetch(reply = { id: 'vm-1', state: 'running' }) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
  };
  return { fetchImpl, calls };
}

test('Freestyle requires a prebuilt Android snapshot and applies a five-hour cap', async () => {
  const fake = fakeFetch({ id: 'fs-1', state: 'starting' });
  const adapter = new FreestyleAdapter({ apiKey: 'test', snapshotId: 'android-snapshot', fetchImpl: fake.fetchImpl });
  const result = await adapter.create({ deviceId: 'device-123', sessionSeconds: 999999 });
  assert.equal(result.externalId, 'fs-1');
  const body = JSON.parse(fake.calls[0].options.body);
  assert.equal(body.maxRunSeconds, 18000);
  assert.equal(body.snapshotId, 'android-snapshot');
});

const FREE_USAGE = { org: { tier: 'free' }, machines: 0, limits: { maxMachines: 1, unlimited: [] }, cost: { costUSD: 0, overageUSD: 0 } };
const MACHINE_ID = 'm_' + 'a'.repeat(26);

function routedFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    calls.push({ url, path, method: options.method || 'GET', headers: options.headers, body: options.body ? JSON.parse(options.body) : undefined });
    const reply = routes[(options.method || 'GET') + ' ' + path];
    if (!reply) return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: 'not_found', message: 'no route ' + path } }) };
    const { status = 200, body } = typeof reply === 'function' ? reply() : reply;
    return { ok: status < 400, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) };
  };
  return { fetchImpl, calls };
}

test('InstaBox creates the documented Android template with idempotency key after proving a free slot', async () => {
  const fake = routedFetch({
    'GET /v1/usage': { body: FREE_USAGE },
    'POST /v1/machines': { status: 202, body: { id: 'op_1', machineId: MACHINE_ID, state: 'queued' } },
  });
  const adapter = new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl });
  const result = await adapter.create({ deviceId: 'device-456' });
  // The machine id is the operation's machineId, never the operation id.
  assert.equal(result.externalId, MACHINE_ID);
  assert.equal(result.operationId, 'op_1');
  const create = fake.calls.find((call) => call.method === 'POST');
  assert.deepEqual(Object.keys(create.body).sort(), ['metadata', 'name', 'templateId']);
  assert.equal(create.body.templateId, 'android');
  assert.equal(create.body.name, 'grix-device-456');
  assert.equal(create.headers['Idempotency-Key'], 'grix-create-device-456');
  assert.equal(create.headers['x-api-key'], 'test');
  assert.equal(create.headers.authorization, undefined);
});

test('InstaBox never creates a machine unless a zero-dollar Free plan with an open slot is proven', async () => {
  for (const [usage, reason] of [
    [{ ...FREE_USAGE, org: { tier: 'pro' } }, 'plan_not_free'],
    [{ ...FREE_USAGE, machines: 1 }, 'no_free_machine_slot'],
    [{ ...FREE_USAGE, cost: { costUSD: 0.12, overageUSD: 0 } }, 'month_cost_not_zero'],
    [{ ...FREE_USAGE, cost: undefined }, 'cost_unknown'],
    [{ ...FREE_USAGE, org: undefined }, 'plan_unknown'],
  ]) {
    const fake = routedFetch({ 'GET /v1/usage': { body: usage } });
    const adapter = new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl });
    await assert.rejects(adapter.create({ deviceId: 'd' }), (error) => error.code === 'INSTABOX_NOT_FREE_SLOT' && error.plan.reason === reason);
    assert.equal(fake.calls.some((call) => call.method === 'POST'), false, reason);
  }
});

test('InstaBox validation uses only GET /v1/machines and GET /v1/usage', async () => {
  const fake = routedFetch({
    'GET /v1/machines': { body: { machines: [{ id: MACHINE_ID, name: 'phone', state: 'running', envNames: ['SECRET'] }], nextCursor: null } },
    'GET /v1/usage': { body: FREE_USAGE },
  });
  const result = await new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl }).validateCredentials();
  assert.deepEqual(fake.calls.map((call) => call.method + ' ' + call.path).sort(), ['GET /v1/machines', 'GET /v1/usage']);
  assert.equal(result.plan.canCreateWithoutSpend, true);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.ok(fake.calls.find((call) => call.path === '/v1/machines').headers['Idempotency-Key']);
});

test('InstaBox lifecycle posts carry Idempotency-Key, exec does not, and pause means suspend', async () => {
  const op = { status: 202, body: { id: 'op', machineId: MACHINE_ID, state: 'queued' } };
  const fake = routedFetch({
    ['POST /v1/machines/' + MACHINE_ID + '/start']: op,
    ['POST /v1/machines/' + MACHINE_ID + '/suspend']: op,
    ['POST /v1/machines/' + MACHINE_ID + '/resume']: op,
    ['POST /v1/machines/' + MACHINE_ID + '/stop']: op,
    ['POST /v1/machines/' + MACHINE_ID + '/exec']: { body: { stdout: '1\n', stderr: '', exitCode: 0, timedOut: false, truncated: false } },
  });
  const adapter = new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl });
  await adapter.start(MACHINE_ID); await adapter.pause(MACHINE_ID); await adapter.resume(MACHINE_ID); await adapter.stop(MACHINE_ID);
  for (const call of fake.calls) assert.ok(call.headers['Idempotency-Key'], call.path);
  assert.equal(new Set(fake.calls.map((call) => call.headers['Idempotency-Key'])).size, 4);
  await adapter.exec(MACHINE_ID, ['docker', 'exec', 'instabox-android', 'getprop', 'sys.boot_completed']);
  await adapter.exec(MACHINE_ID, 'echo hi');
  const [argvCall, cmdCall] = fake.calls.slice(-2);
  assert.deepEqual(argvCall.body.argv, ['docker', 'exec', 'instabox-android', 'getprop', 'sys.boot_completed']);
  assert.equal(argvCall.body.cmd, undefined);
  assert.equal(cmdCall.body.cmd, 'echo hi');
  assert.equal(cmdCall.body.argv, undefined);
  assert.equal(argvCall.headers['Idempotency-Key'], undefined);
});

test('InstaBox desktop start and stream link use the documented bodies; ids are validated', async () => {
  const fake = routedFetch({
    ['POST /v1/machines/' + MACHINE_ID + '/desktop']: { body: { installed: true, running: true } },
    ['POST /v1/machines/' + MACHINE_ID + '/desktop/stream']: { body: { url: 'https://dash.example/desktop/x#token=secret', expiresAt: '2026-12-02T21:00:00Z' } },
  });
  const adapter = new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl });
  await adapter.desktopStart(MACHINE_ID);
  const link = await adapter.desktopStreamUrl(MACHINE_ID, { ttlSeconds: 600 });
  assert.deepEqual(fake.calls[0].body, { action: 'start', width: 720, height: 1280 });
  assert.deepEqual(fake.calls[1].body, { viewOnly: false, ttlSeconds: 600 });
  assert.ok(link.url && link.expiresAt);
  await assert.rejects(adapter.getMachine('../../v1/keys'), (error) => error.code === 'INVALID_MACHINE_ID');
});

test('InstaBox surfaces the API error envelope and times out stuck requests', async (t) => {
  // AbortSignal.timeout uses an unref'd timer; keep the test process alive while the mocked fetch waits for abort.
  const keepAlive = setTimeout(() => {}, 100);
  t.after(() => clearTimeout(keepAlive));
  const fake = routedFetch({ 'GET /v1/usage': { status: 429, body: { error: { code: 'rate_limited', message: 'slow down', retryable: true, retryAfterSeconds: 7 } } } });
  const adapter = new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl });
  await assert.rejects(adapter.getUsage(), (error) => error.code === 'rate_limited' && error.message === 'slow down' && error.retryAfterSeconds === 7 && error.retryable === true);
  const hung = new InstaBoxAdapter({ apiKey: 'test', requestTimeoutMs: 20, fetchImpl: (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason))) });
  await assert.rejects(hung.getUsage(), (error) => error.code === 'PROVIDER_TIMEOUT');
  await assert.rejects(new InstaBoxAdapter({ fetchImpl: fake.fetchImpl }).getUsage(), /INSTABOX_API_KEY is required/);
});

test('InstaBox operation waiting stops on success and reports failure', async () => {
  let polls = 0;
  const fake = routedFetch({ 'GET /v1/operations/op_1': () => ({ body: { id: 'op_1', state: ++polls < 2 ? 'running' : 'succeeded' } }) });
  const adapter = new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl, sleep: async () => {} });
  assert.equal((await adapter.waitForOperation('op_1')).state, 'succeeded');
  const failing = routedFetch({ 'GET /v1/operations/op_2': { body: { id: 'op_2', state: 'failed', error: { code: 'no_capacity', message: 'no room', retryable: true } } } });
  await assert.rejects(new InstaBoxAdapter({ apiKey: 'test', fetchImpl: failing.fetchImpl }).waitForOperation('op_2'), (error) => error.code === 'no_capacity' && error.retryable);
});

test('GratisVPS is an enrolled agent, not a provisioner', () => {
  const adapter = new GratisVpsAgentAdapter({ agentUrl: 'https://node.example', token: 'secret' });
  assert.equal(adapter.interactiveAndroid, false);
  assert.equal(adapter.persistentStorage, true);
  assert.equal(typeof adapter.create, 'undefined');
});

test('GitHub Emuly is CI-only and cannot serve persistent interactive sessions', () => {
  const adapter = new GitHubEmulyAdapter({ token: 'test', owner: 'owner', repo: 'repo' });
  assert.equal(adapter.interactiveAndroid, false);
  assert.equal(adapter.persistentStorage, false);
  assert.equal(adapter.supportsPause, false);
});

test('Nredroid adapter talks only to an enrolled worker agent and preserves its host-owned storage', async () => {
  const id = 'nr_12345678-1234-4234-8234-123456789abc';
  const fake = routedFetch({
    'GET /api/v1/health': { body: { ok: true, provider: 'nredroid', kernel: { binderfs: true }, gpu: false } },
    'GET /api/v1/devices': { body: { devices: [{ id, state: 'running' }] } },
    'POST /api/v1/devices': { status: 202, body: { id, state: 'starting' } },
    ['GET /api/v1/devices/' + id]: { body: { id, state: 'running' } },
    ['POST /api/v1/devices/' + id + '/verify']: { body: { ready: true, checks: { streamingHealthy: { ok: true } }, failed: [], handshake: { bootCompleted: true, adbHealthy: true, storageMounted: true, streamingHealthy: true, androidVersion: '14' } } },
    ['POST /api/v1/devices/' + id + '/pause']: { body: { id, state: 'paused' } },
    ['POST /api/v1/devices/' + id + '/resume']: { body: { id, state: 'running' } },
    ['POST /api/v1/devices/' + id + '/stop']: { body: { id, state: 'exited' } },
    ['DELETE /api/v1/devices/' + id + '/delete']: { body: { deleted: true, storagePreserved: true } },
  });
  const adapter = new NredroidAgentAdapter({ agentUrl: 'http://worker.internal:8091', token: 'worker-secret', fetchImpl: fake.fetchImpl });
  assert.equal((await adapter.health()).ok, true);
  assert.equal((await adapter.listDevices()).devices[0].id, id);
  const created = await adapter.create({ deviceId: 'grix-device', metadata: { androidVersion: '14' } });
  assert.equal(created.externalId, id);
  assert.equal(JSON.parse(fake.calls.find((call) => call.method === 'POST' && call.path === '/api/v1/devices').options.body).androidVersion, '14');
  assert.equal((await adapter.verify(id)).ready, true);
  await adapter.pause(id); await adapter.resume(id); await adapter.stop(id); await adapter.delete(id);
  assert.ok(fake.calls.every((call) => call.options.headers.authorization === 'Bearer worker-secret'));
  assert.equal(adapter.interactiveAndroid, true);
  assert.equal(adapter.persistentStorage, true);
  assert.equal(NredroidAgentAdapter.nodeStateFor('running'), 'provisioning');
  assert.equal(NredroidAgentAdapter.nodeStateFor('paused'), 'paused');
});
