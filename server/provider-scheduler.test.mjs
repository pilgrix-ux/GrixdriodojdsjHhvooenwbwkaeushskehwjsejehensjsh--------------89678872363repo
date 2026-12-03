import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseProvider, makeSessionRequest, providerCanServe, reserveQuota } from './provider-scheduler.mjs';

const base = {
  enabled: true, health: 'healthy', interactiveAndroid: true, persistentStorage: true,
  maxSessionSeconds: 18000, running: 0, maxConcurrent: 2,
  remainingVcpuHours: 200, monthlyVcpuHours: 200,
  remainingMemoryGibHours: 400, monthlyMemoryGibHours: 400,
  vcpusPerDevice: 4, memoryGibPerDevice: 8, androidVersions: ['14'],
};

test('default request is five hours with persistent storage', () => {
  const request = makeSessionRequest();
  assert.equal(request.sessionSeconds, 18000);
  assert.equal(request.storagePolicy, 'persistent');
  assert.equal(request.androidVersion, '14');
});

test('rejects ephemeral providers for persistent Android sessions', () => {
  assert.equal(providerCanServe({ ...base, persistentStorage: false }, makeSessionRequest()).reason, 'persistent_storage_unavailable');
});

test('rejects CI-only provider for interactive Android session', () => {
  assert.equal(providerCanServe({ ...base, interactiveAndroid: false }, makeSessionRequest()).reason, 'not_interactive_android');
});

test('rejects provider concurrency and monthly quota exhaustion', () => {
  assert.equal(providerCanServe({ ...base, running: 2 }, makeSessionRequest()).reason, 'provider_concurrency_limit');
  assert.equal(providerCanServe({ ...base, remainingVcpuHours: 0 }, makeSessionRequest()).reason, 'monthly_compute_quota_exhausted');
});

test('balanced scheduler chooses the least loaded eligible provider', () => {
  const selected = chooseProvider([
    { ...base, id: 'loaded', running: 2 },
    { ...base, id: 'available', running: 0 },
  ], makeSessionRequest());
  assert.equal(selected.provider.id, 'available');
});

test('five-hour session reserves 20 vCPU-hours and 40 GiB-hours on 4/8 VM', () => {
  const reservation = reserveQuota(base, makeSessionRequest());
  assert.equal(reservation.vcpuHours, 20);
  assert.equal(reservation.memoryGibHours, 40);
});

test('does not schedule Nredroid for browser sessions until its stream adapter is verified', () => {
  const nredroid = { ...base, id: 'nredroid', supportsBrowserStreaming: false };
  assert.equal(providerCanServe(nredroid, makeSessionRequest()).reason, 'browser_streaming_unavailable');
  assert.equal(providerCanServe(nredroid, makeSessionRequest({ requiresBrowserStreaming: false })).ok, true);
});
