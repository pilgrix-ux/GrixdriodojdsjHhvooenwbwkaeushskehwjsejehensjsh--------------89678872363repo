import test from 'node:test';
import assert from 'node:assert/strict';
import { DistributedProviderPool } from './provider-pool.mjs';

function snapshot(overrides = {}) {
  return {
    id: 'instabox', enabled: true, health: 'healthy', interactiveAndroid: true,
    persistentStorage: true, maxSessionSeconds: 28800, running: 0, maxConcurrent: 1,
    remainingVcpuHours: 100, monthlyVcpuHours: 100,
    remainingMemoryGibHours: 200, monthlyMemoryGibHours: 200,
    vcpusPerDevice: 4, memoryGibPerDevice: 8, androidVersions: ['14'],
    ...overrides,
  };
}

function fakeRegistry() {
  const nodes = [];
  const usage = [];
  return {
    nodes, usage,
    async upsertProviderNode(row) {
      const node = {
        provider_id: row.providerId,
        external_id: row.externalId,
        label: row.label,
        node_state: row.state,
        session_expires_at: row.sessionExpiresAt,
        capabilities: row.capabilities,
        resource_snapshot: row.resourceSnapshot,
      };
      const index = nodes.findIndex((item) => item.provider_id === row.providerId && item.external_id === row.externalId);
      if (index < 0) nodes.push(node); else nodes[index] = node;
      return node;
    },
    async recordUsage(row) { usage.push(row); },
    async listProviders() { return nodes; },
  };
}

test('pool provisions a machine as provisioning, never ready based only on provider state', async () => {
  const registry = fakeRegistry();
  const adapter = {
    id: 'instabox', kind: 'android-container-vm', interactiveAndroid: true,
    persistentStorage: true, supportsPause: true, maxSessionSeconds: 28800,
    async create() { return { externalId: 'machine-1', state: 'running' }; },
    async pause() {},
  };
  const pool = new DistributedProviderPool({
    adapters: [adapter], registry,
    providerSnapshots: async () => [snapshot()],
  });
  const result = await pool.provision({ requestId: 'request-1' });
  assert.equal(result.externalId, 'machine-1');
  assert.equal(result.state, 'provisioning');
  assert.equal(registry.nodes[0].node_state, 'provisioning');
  assert.ok(Date.parse(result.sessionExpiresAt) > Date.now() + 4.9 * 60 * 60 * 1000);
  assert.equal(registry.usage.length, 1);
});

test('provider node becomes ready only after every Android and streaming handshake check passes', async () => {
  const registry = fakeRegistry();
  const adapter = {
    id: 'instabox', interactiveAndroid: true, persistentStorage: true,
    async create() { return { externalId: 'machine-2', state: 'starting' }; },
  };
  const pool = new DistributedProviderPool({
    adapters: [adapter], registry,
    providerSnapshots: async () => [snapshot()],
  });
  await pool.provision({ requestId: 'request-2' });
  await assert.rejects(
    () => pool.markReady('instabox', 'machine-2', { bootCompleted: true, adbHealthy: true }),
    { code: 'ANDROID_HANDSHAKE_INCOMPLETE' },
  );
  const ready = await pool.markReady('instabox', 'machine-2', {
    bootCompleted: true, adbHealthy: true, storageMounted: true,
    streamingHealthy: true, androidVersion: '14',
  });
  assert.equal(ready.node_state, 'ready');
  assert.equal(ready.capabilities.streamingHealthy, true);
});

test('failed registry persistence stops the provider but never deletes persistent storage', async () => {
  const calls = [];
  const registry = {
    async upsertProviderNode() { throw new Error('database unavailable'); },
    async recordUsage() {},
  };
  const adapter = {
    id: 'instabox', interactiveAndroid: true, persistentStorage: true,
    async create() { return { externalId: 'machine-3', state: 'starting' }; },
    async stop(id) { calls.push(['stop', id]); },
    async delete(id) { calls.push(['delete', id]); },
  };
  const pool = new DistributedProviderPool({
    adapters: [adapter], registry,
    providerSnapshots: async () => [snapshot()],
  });
  await assert.rejects(() => pool.provision({ requestId: 'request-3' }), /database unavailable/);
  assert.deepEqual(calls, [['stop', 'machine-3']]);
});

test('expired provisioning nodes are stopped even if the worker never reports ready', async () => {
  const registry = fakeRegistry();
  const calls = [];
  const adapter = {
    id: 'instabox', interactiveAndroid: true, persistentStorage: true,
    async create() { return { externalId: 'machine-4', state: 'starting' }; },
    async pause(id) { calls.push(['pause', id]); },
    async stop(id) { calls.push(['stop', id]); },
  };
  const pool = new DistributedProviderPool({
    adapters: [adapter], registry,
    providerSnapshots: async () => [snapshot()],
  });
  await pool.provision({ requestId: 'request-4', sessionSeconds: 60 });
  const expired = await pool.sweepExpired(Date.now() + 61_000);
  assert.equal(expired.length, 1);
  assert.deepEqual(calls[0], ['stop', 'machine-4']);
  assert.equal(registry.nodes[0].node_state, 'stopped');
});


test('pause/resume keep the active deadline, then a later start renews a two-hour window on the same machine', async () => {
  const registry = fakeRegistry();
  let now = Date.now();
  const calls = [];
  const adapter = {
    id: 'instabox', interactiveAndroid: true, persistentStorage: true,
    maxSessionSeconds: 7200,
    async create() { return { externalId: 'machine-5', state: 'starting' }; },
    async pause(id) { calls.push(['pause', id]); },
    async resume(id) { calls.push(['resume', id]); },
    async start(id) { calls.push(['start', id]); },
    async stop(id) { calls.push(['stop', id]); },
  };
  const pool = new DistributedProviderPool({
    adapters: [adapter], registry,
    providerSnapshots: async () => [snapshot({ maxSessionSeconds: 7200 })],
    now: () => now,
  });
  const created = await pool.provision({ requestId: 'request-5', sessionSeconds: 120 });
  const deadline = created.registryNode.session_expires_at;
  await pool.lifecycle('instabox', 'machine-5', 'pause');
  assert.equal(registry.nodes[0].session_expires_at, deadline);
  now += 60_000;
  await pool.lifecycle('instabox', 'machine-5', 'resume');
  assert.equal(registry.nodes[0].session_expires_at, deadline, 'a resume during the active window does not extend it');
  assert.equal(registry.nodes[0].node_state, 'provisioning');

  // The run expires and is stopped, but the provider machine and persistent disk remain registered.
  now = Date.parse(deadline) + 1;
  await pool.lifecycle('instabox', 'machine-5', 'stop');
  assert.equal(registry.nodes[0].node_state, 'stopped');
  const diskMachineIdBefore = registry.nodes[0].external_id;

  // Starting the existing machine after expiry renews only the runtime window, never provisions a new one.
  await pool.lifecycle('instabox', 'machine-5', 'start');
  assert.equal(calls.at(-1)[0], 'start');
  assert.equal(registry.nodes[0].external_id, diskMachineIdBefore);
  assert.equal(registry.nodes[0].node_state, 'provisioning');
  const renewedDeadline = Date.parse(registry.nodes[0].session_expires_at);
  assert.ok(renewedDeadline >= now + 7200_000 - 1000);
  assert.ok(renewedDeadline <= now + 7200_000 + 1000);

  // A paused machine opened after the next deadline also resumes on its existing machine and receives a new window.
  now = renewedDeadline + 1;
  await pool.lifecycle('instabox', 'machine-5', 'resume');
  assert.equal(calls.at(-1)[0], 'resume');
  assert.equal(registry.nodes[0].external_id, diskMachineIdBefore);
  assert.ok(Date.parse(registry.nodes[0].session_expires_at) > now);
});

test('the expiry sweeper stops a paused machine without deleting persistent data', async () => {
  const registry = fakeRegistry();
  let now = Date.now();
  const calls = [];
  const adapter = {
    id: 'instabox', interactiveAndroid: true, persistentStorage: true,
    async create() { return { externalId: 'machine-6', state: 'starting' }; },
    async pause(id) { calls.push(['pause', id]); },
    async stop(id) { calls.push(['stop', id]); },
    async delete(id) { calls.push(['delete', id]); },
  };
  const pool = new DistributedProviderPool({
    adapters: [adapter], registry,
    providerSnapshots: async () => [snapshot()],
    now: () => now,
  });
  await pool.provision({ requestId: 'request-6', sessionSeconds: 60 });
  await pool.lifecycle('instabox', 'machine-6', 'pause');
  const deadline = registry.nodes[0].session_expires_at;
  now = Date.parse(deadline);
  const expired = await pool.sweepExpired();
  assert.deepEqual(expired, [{ providerId: 'instabox', externalId: 'machine-6', action: 'stop', stopped: true }]);
  assert.deepEqual(calls, [['pause', 'machine-6'], ['stop', 'machine-6']]);
  assert.equal(registry.nodes[0].node_state, 'stopped');
  assert.equal(registry.nodes[0].session_expires_at, deadline);
  assert.equal(calls.some(([action]) => action === 'delete'), false);
});

test('pool refuses to claim a CI worker can serve a persistent interactive phone', async () => {
  const pool = new DistributedProviderPool({
    adapters: [{ id: 'github-emuly', interactiveAndroid: false, persistentStorage: false }],
    registry: {},
    providerSnapshots: async () => [snapshot({
      id: 'github-emuly', interactiveAndroid: false, persistentStorage: false,
      maxSessionSeconds: 21600, maxConcurrent: 10,
    })],
  });
  await assert.rejects(() => pool.provision(), { code: 'NO_ELIGIBLE_PROVIDER' });
});

test('failover provisions on a different provider and preserves the old persistent node without copying userdata', async () => {
  const registry = fakeRegistry();
  await registry.upsertProviderNode({
    providerId: 'nredroid', externalId: 'nr_old', label: 'old Nredroid phone', state: 'ready',
    sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    capabilities: { ownerId: '00000000-0000-4000-8000-000000000001', androidVersion: '14', deviceModel: 'generic_x86_64' },
    resourceSnapshot: { disk: 'preserve-me' },
  });
  const calls = [];
  const nredroid = {
    id: 'nredroid', interactiveAndroid: true, persistentStorage: true,
    async pause(id) { calls.push(['pause', id]); },
  };
  const instabox = {
    id: 'instabox', interactiveAndroid: true, persistentStorage: true, maxSessionSeconds: 7200,
    async create() { return { externalId: 'insta-new', state: 'starting' }; },
  };
  const pool = new DistributedProviderPool({
    adapters: [nredroid, instabox], registry,
    providerSnapshots: async () => [
      snapshot({ id: 'nredroid', maxConcurrent: 2, running: 1, maxSessionSeconds: 18000 }),
      snapshot({ id: 'instabox', maxConcurrent: 1, running: 0, maxSessionSeconds: 7200 }),
    ],
  });
  const result = await pool.failover({ providerId: 'nredroid', externalId: 'nr_old', requestId: 'switch-1', sessionSeconds: 3600 });
  assert.equal(result.providerId, 'instabox');
  assert.equal(result.externalId, 'insta-new');
  assert.equal(result.failover.dataCopied, false);
  assert.equal(result.failover.oldRuntimePaused, true);
  assert.equal(registry.nodes.find((n) => n.external_id === 'nr_old').node_state, 'cooldown');
  assert.equal(registry.nodes.find((n) => n.external_id === 'nr_old').resource_snapshot.disk, 'preserve-me');
  assert.equal(registry.nodes.find((n) => n.external_id === 'insta-new').node_state, 'provisioning');
  assert.deepEqual(calls, [['pause', 'nr_old']]);
});


test('expired provider cleanup failure marks the node unhealthy and preserves its disk', async () => {
  const registry = fakeRegistry();
  registry.nodes.push({
    provider_id: 'instabox',
    external_id: 'machine-offline',
    label: 'offline machine',
    node_state: 'ready',
    session_expires_at: new Date(Date.now() - 60_000).toISOString(),
    capabilities: { persistentStorage: true },
    resource_snapshot: { disk: 'keep-this-volume' },
  });
  const adapter = {
    id: 'instabox',
    interactiveAndroid: true,
    persistentStorage: true,
    async stop() { throw new Error('provider API unreachable'); },
  };
  const pool = new DistributedProviderPool({
    adapters: [adapter],
    registry,
    providerSnapshots: async () => [snapshot()],
  });

  const results = await pool.sweepExpired();
  assert.equal(results.length, 1);
  assert.equal(results[0].stopped, false);
  assert.equal(results[0].registryUpdated, true);
  assert.equal(registry.nodes[0].node_state, 'unhealthy');
  assert.equal(registry.nodes[0].resource_snapshot.disk, 'keep-this-volume');
  assert.equal(registry.nodes[0].resource_snapshot.persistentStoragePreserved, true);
  assert.match(registry.nodes[0].resource_snapshot.expiryCleanupFailure, /provider API unreachable/);
});
