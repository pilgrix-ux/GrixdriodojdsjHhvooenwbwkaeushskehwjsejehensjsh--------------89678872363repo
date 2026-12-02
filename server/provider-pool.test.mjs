import test from 'node:test';
import assert from 'node:assert/strict';
import { DistributedProviderPool } from './provider-pool.mjs';

test('pool provisions through the balanced eligible provider and persists a five-hour deadline', async () => {
  const calls = [];
  const registry = {
    async upsertProviderNode(row) { calls.push(row); return row; },
    async recordUsage(row) { calls.push(row); },
    async listProviders() { return []; },
  };
  const adapters = [{
    id: 'instabox', kind: 'android-container-vm', interactiveAndroid: true,
    persistentStorage: true, supportsPause: true, maxSessionSeconds: 28800,
    async create(input) { calls.push(input); return { externalId: 'machine-1', state: 'starting' }; },
  }];
  const pool = new DistributedProviderPool({
    adapters, registry,
    providerSnapshots: async () => [{
      id: 'instabox', enabled: true, health: 'healthy', interactiveAndroid: true,
      persistentStorage: true, maxSessionSeconds: 28800, running: 0, maxConcurrent: 1,
      remainingVcpuHours: 100, monthlyVcpuHours: 100,
      remainingMemoryGibHours: 200, monthlyMemoryGibHours: 200,
      vcpusPerDevice: 4, memoryGibPerDevice: 8, androidVersions: ['14'],
    }],
  });
  const result = await pool.provision({ requestId: 'request-1' });
  assert.equal(result.externalId, 'machine-1');
  assert.equal(result.state, 'provisioning');
  assert.ok(Date.parse(result.sessionExpiresAt) > Date.now() + 4.9 * 60 * 60 * 1000);
  assert.equal(calls.find((item) => item.providerId === 'instabox').state, 'provisioning');
});

test('pool refuses to claim a CI worker can serve a persistent interactive phone', async () => {
  const pool = new DistributedProviderPool({
    adapters: [{ id: 'github-emuly', interactiveAndroid: false, persistentStorage: false }],
    registry: {},
    providerSnapshots: async () => [{
      id: 'github-emuly', enabled: true, health: 'healthy', interactiveAndroid: false,
      persistentStorage: false, maxSessionSeconds: 21600, running: 0, maxConcurrent: 10,
      remainingVcpuHours: 100, monthlyVcpuHours: 100,
      remainingMemoryGibHours: 100, monthlyMemoryGibHours: 100,
    }],
  });
  await assert.rejects(() => pool.provision(), { code: 'NO_ELIGIBLE_PROVIDER' });
});
