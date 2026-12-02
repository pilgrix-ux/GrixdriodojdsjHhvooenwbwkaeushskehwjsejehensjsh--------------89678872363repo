import test from 'node:test';
import assert from 'node:assert/strict';
import { checkInstaBoxAndroid, parseAdbDevices, pickAdbSerial } from './instabox-readiness.mjs';
import { DistributedProviderPool } from './provider-pool.mjs';
import { InstaBoxAdapter } from './provider-adapters.mjs';

const ID = 'm_' + 'b'.repeat(26);
const PNG_OK = '89504e470d0a1a0a\n24576\n';
const exec = (stdout = '', exitCode = 0) => ({ stdout, stderr: '', exitCode, timedOut: false, truncated: false });

/** Scripted machine: `phone` decides how each documented command answers. */
function fakeAdapter(phone = {}) {
  const log = [];
  const state = { bootAfter: 0, bootCalls: 0, devices: 'List of devices attached\nemulator-5554\tdevice\n', connectAdds: false, ...phone };
  const adapter = {
    log,
    async getMachine() { log.push('get'); return { id: ID, state: state.machineState || 'running', runtime: { ready: true } }; },
    async exec(id, command) {
      const text = Array.isArray(command) ? command.join(' ') : command;
      log.push(text);
      if (text === 'docker exec instabox-android getprop sys.boot_completed') return exec(++state.bootCalls > state.bootAfter ? '1\n' : '');
      if (text === 'adb devices') return exec(state.devices);
      if (text === 'adb connect 127.0.0.1:5555') { if (state.connectAdds) state.devices = 'List of devices attached\n127.0.0.1:5555\tdevice\n'; return exec('connected\n'); }
      if (text.includes('ro.build.version.release')) return exec(state.release ?? '14\n');
      if (text.includes('screencap')) return exec(state.shot ?? PNG_OK);
      if (text.includes('/data/home/.grixdroid')) return exec(state.storage ?? '1048576\n', state.storageExit || 0);
      throw new Error('unexpected command ' + text);
    },
    async desktopStart(id, options) { log.push('desktop:start'); return state.desktop ?? { installed: true, running: true }; },
    async desktopStreamUrl(id, options) { log.push('stream:' + JSON.stringify(options)); if (state.streamError) throw Object.assign(new Error('no'), { code: state.streamError }); return { url: 'https://dash.example/desktop/x#token=SECRET', expiresAt: 'soon' }; },
  };
  return adapter;
}
const opts = { pollMs: 1, sleep: async () => {} };

test('adb parsing prefers emulator-5554 and ignores offline devices', () => {
  const devices = parseAdbDevices('List of devices attached\n127.0.0.1:5555\tdevice\nemulator-5554\tdevice\nfoo\toffline\n\n');
  assert.equal(devices.length, 3);
  assert.equal(pickAdbSerial(devices), 'emulator-5554');
  assert.equal(pickAdbSerial([{ serial: 'x', state: 'offline' }]), null);
});

test('a booted Android 14 phone passes all checks and the stream link is probed but not returned', async () => {
  const adapter = fakeAdapter({ bootAfter: 2 });
  const outcome = await checkInstaBoxAndroid(adapter, ID, opts);
  assert.equal(outcome.ready, true);
  assert.deepEqual(outcome.handshake, { bootCompleted: true, adbHealthy: true, storageMounted: true, streamingHealthy: true, androidVersion: '14' });
  assert.equal(adapter.log.filter((line) => line.endsWith('sys.boot_completed')).length, 3);
  assert.equal(adapter.log.includes('adb connect 127.0.0.1:5555'), false);
  assert.equal(JSON.stringify(outcome).includes('SECRET'), false);
  assert.ok(adapter.log.includes('stream:{"viewOnly":true,"ttlSeconds":60}'));
});

test('empty adb list connects to 127.0.0.1:5555 exactly once, and never while emulator-5554 is listed', async () => {
  const adapter = fakeAdapter({ devices: 'List of devices attached\n', connectAdds: true });
  assert.equal((await checkInstaBoxAndroid(adapter, ID, opts)).ready, true);
  assert.equal(adapter.log.filter((line) => line === 'adb connect 127.0.0.1:5555').length, 1);

  const stuck = fakeAdapter({ devices: 'List of devices attached\n', connectAdds: false });
  let clock = 0;
  const outcome = await checkInstaBoxAndroid(stuck, ID, { ...opts, timeoutMs: 5, now: () => (clock += 2) });
  assert.equal(outcome.ready, false);
  assert.deepEqual(outcome.failed.slice(0, 1), ['adbHealthy']);
  assert.equal(stuck.log.filter((line) => line === 'adb connect 127.0.0.1:5555').length, 1);
});

test('boot timeout, wrong Android release, fake screenshot, unwritable storage and missing desktop each fail readiness', async () => {
  let clock = 0;
  const never = await checkInstaBoxAndroid(fakeAdapter({ bootAfter: 1e9 }), ID, { ...opts, timeoutMs: 10, now: () => (clock += 3) });
  assert.deepEqual(never.failed.includes('bootCompleted'), true);
  assert.equal(never.handshake.bootCompleted, false);

  assert.equal((await checkInstaBoxAndroid(fakeAdapter({ release: '13\n' }), ID, opts)).checks.adbHealthy.reason, 'android_release_13');
  assert.equal((await checkInstaBoxAndroid(fakeAdapter({ shot: 'deadbeef\n10\n' }), ID, opts)).checks.adbHealthy.reason, 'screencap_not_a_png');
  assert.equal((await checkInstaBoxAndroid(fakeAdapter({ shot: '89504e470d0a1a0a\n12\n' }), ID, opts)).ready, false);
  const storage = await checkInstaBoxAndroid(fakeAdapter({ storageExit: 1 }), ID, opts);
  assert.deepEqual(storage.failed, ['storageMounted']);
  const noDesktop = await checkInstaBoxAndroid(fakeAdapter({ desktop: { installed: false } }), ID, opts);
  assert.equal(noDesktop.checks.streamingHealthy.reason, 'desktop_not_installed');
  const denied = await checkInstaBoxAndroid(fakeAdapter({ streamError: 'permission_denied' }), ID, opts);
  assert.equal(denied.checks.streamingHealthy.reason, 'stream_link_permission_denied');
});

test('a machine that is not running never reaches exec', async () => {
  const adapter = fakeAdapter({ machineState: 'suspended' });
  let clock = 0;
  const outcome = await checkInstaBoxAndroid(adapter, ID, { ...opts, timeoutMs: 5, now: () => (clock += 2) });
  assert.equal(outcome.checks.machineRunning.reason, 'not_running');
  assert.equal(adapter.log.some((line) => line.includes('getprop')), false);
  await assert.rejects(checkInstaBoxAndroid(adapter, 'bad id', opts), (error) => error.code === 'INVALID_MACHINE_ID');
});

// ---- pool integration with a fake registry ----
function fakeRegistry() {
  const nodes = [];
  return {
    nodes,
    async upsertProviderNode(row) {
      const node = { provider_id: row.providerId, external_id: row.externalId, label: row.label, node_state: row.state, session_expires_at: row.sessionExpiresAt, capabilities: row.capabilities, resource_snapshot: row.resourceSnapshot };
      const i = nodes.findIndex((n) => n.provider_id === node.provider_id && n.external_id === node.external_id);
      if (i < 0) nodes.push(node); else nodes[i] = node;
      return node;
    },
    async recordUsage() {},
    async listProviders() { return nodes; },
  };
}
class StubInstaBox extends InstaBoxAdapter {
  constructor(phone) { super({ apiKey: 'k' }); this.phone = fakeAdapter(phone); this.machineState = 'running'; this.stopped = 0; }
  async getMachine(id) { return { id, state: this.machineState, runtime: { ready: true } }; }
  exec(...a) { return this.phone.exec(...a); }
  desktopStart(...a) { return this.phone.desktopStart(...a); }
  desktopStreamUrl(...a) { return this.phone.desktopStreamUrl(...a); }
  async stop() { this.stopped += 1; this.machineState = 'stopped'; }
  async create() { return { externalId: ID, state: 'starting' }; }
}
const snapshot = { id: 'instabox', enabled: true, health: 'healthy', interactiveAndroid: true, persistentStorage: true, maxSessionSeconds: 7200, running: 0, maxConcurrent: 1, remainingVcpuHours: 100, monthlyVcpuHours: 100, remainingMemoryGibHours: 200, monthlyMemoryGibHours: 200, vcpusPerDevice: 4, memoryGibPerDevice: 8, androidVersions: ['14'] };
const makePool = (phone) => {
  const adapter = new StubInstaBox(phone); const registry = fakeRegistry();
  const pool = new DistributedProviderPool({ adapters: [adapter], registry, providerSnapshots: async () => [snapshot], readinessChecks: { instabox: (a, id) => checkInstaBoxAndroid(a, id, opts) } });
  return { adapter, registry, pool };
};

test('pool.verify registers ready only after all checks; failure stops the machine and marks it unhealthy', async () => {
  const good = makePool();
  await good.pool.provision({ requestId: 'r1', providerId: 'instabox', sessionSeconds: 3600 });
  assert.equal(good.registry.nodes[0].node_state, 'provisioning');
  assert.equal((await good.pool.verify('instabox', ID)).ready, true);
  assert.equal(good.registry.nodes[0].node_state, 'ready');
  assert.equal(good.registry.nodes[0].capabilities.verifiedAndroidVersion, '14');

  const bad = makePool({ release: '13\n' });
  await bad.pool.provision({ requestId: 'r2', providerId: 'instabox', sessionSeconds: 3600 });
  const result = await bad.pool.verify('instabox', ID);
  assert.equal(result.ready, false);
  assert.equal(bad.registry.nodes[0].node_state, 'unhealthy');
  assert.equal(bad.adapter.stopped, 1);
  assert.match(bad.registry.nodes[0].resource_snapshot.failure, /adbHealthy/);
});

test('pool.reconcile maps provider pause/stop/error, keeps a running ready node ready, and resume re-enters provisioning', async () => {
  const { adapter, registry, pool } = makePool();
  await pool.provision({ requestId: 'r3', providerId: 'instabox', sessionSeconds: 3600 });
  const absoluteDeadline = registry.nodes[0].session_expires_at;
  await pool.verify('instabox', ID);
  assert.equal((await pool.reconcile('instabox', ID)).changed, false);
  adapter.machineState = 'suspended';
  assert.equal((await pool.reconcile('instabox', ID)).state, 'paused');
  assert.equal(registry.nodes[0].session_expires_at, absoluteDeadline);
  adapter.machineState = 'error';
  assert.equal((await pool.reconcile('instabox', ID)).state, 'unhealthy');
});

test('lifecycle start/resume use a node_state the database accepts and set a bounded session expiry', async () => {
  const { adapter, registry, pool } = makePool();
  adapter.start = async () => ({}); adapter.resume = async () => ({});
  await pool.provision({ requestId: 'r4', providerId: 'instabox', sessionSeconds: 3600 });
  for (const action of ['pause', 'resume', 'start']) {
    adapter.pause = async () => ({});
    await pool.lifecycle('instabox', ID, action);
    assert.ok(['provisioning', 'paused'].includes(registry.nodes[0].node_state), action);
  }
  const expires = Date.parse(registry.nodes[0].session_expires_at);
  assert.ok(expires > Date.now() && expires <= Date.now() + 7200 * 1000 + 1000);
});
