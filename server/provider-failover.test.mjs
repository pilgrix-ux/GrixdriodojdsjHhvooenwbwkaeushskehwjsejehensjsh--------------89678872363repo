import test from 'node:test';
import assert from 'node:assert/strict';
import { getProviderQuotaState, selectAndroidProvider } from './provider-failover.mjs';

const now = Date.parse('2026-12-03T20:00:00.000Z');
const provider = (overrides = {}) => ({
  id: 'emuly-1',
  type: 'emuly',
  runtimeFamily: 'android-emulator-avd',
  status: 'online',
  lastHeartbeatAt: new Date(now - 5_000).toISOString(),
  capacity: 1,
  activeSessions: 1,
  quotaRemainingMs: 60 * 60_000,
  capabilities: ['browser-stream', 'touch', 'keyboard', 'audio'],
  ...overrides,
});

test('keeps the current provider while it is healthy and has quota', () => {
  const current = provider();
  const result = selectAndroidProvider({
    providers: [current, provider({ id: 'cf-1', type: 'cuttlefish', capacity: 4, activeSessions: 0, priority: 10 })],
    currentProviderId: 'emuly-1',
    now,
  });
  assert.equal(result.provider.id, 'emuly-1');
  assert.equal(result.reason, 'current-provider-healthy');
});

test('moves to Cuttlefish when Emuly quota is exhausted', () => {
  const emuly = provider({ quotaRemainingMs: 0 });
  const cuttlefish = provider({
    id: 'cf-1', type: 'cuttlefish', runtimeFamily: 'cuttlefish',
    capacity: 4, activeSessions: 0, quotaRemainingMs: null,
  });
  const result = selectAndroidProvider({ providers: [emuly, cuttlefish], currentProviderId: 'emuly-1', now });
  assert.equal(result.provider.id, 'cf-1');
  assert.equal(result.reason, 'current-provider-unavailable-or-quota-exhausted');
  assert.equal(result.dataContinuity, 'reinstall-and-restore-supported-data-only');
});

test('selects Nredroid when it is enrolled, healthy and advertises browser streaming', () => {
  const nredroid = provider({
    id: 'nredroid-1', type: 'nredroid', runtimeFamily: 'redroid-container',
    capacity: 6, activeSessions: 0, quotaRemainingMs: null,
    capabilities: ['browser-stream', 'touch', 'keyboard', 'audio', 'clipboard'],
  });
  const result = selectAndroidProvider({
    providers: [provider({ quotaRemainingMs: 0 }), nredroid],
    currentProviderId: 'emuly-1',
    requiredCapabilities: ['browser-stream', 'touch', 'keyboard'],
    now,
  });
  assert.equal(result.provider.id, 'nredroid-1');
  assert.equal(result.dataContinuity, 'reinstall-and-restore-supported-data-only');
});

test('does not select Nredroid for browser sessions until its worker advertises streaming', () => {
  const nredroid = provider({
    id: 'nredroid-1', type: 'nredroid', runtimeFamily: 'redroid-container',
    capacity: 6, activeSessions: 0, quotaRemainingMs: null,
    capabilities: ['touch', 'keyboard', 'adb'],
  });
  const result = selectAndroidProvider({
    providers: [nredroid],
    requiredCapabilities: ['browser-stream'],
    now,
  });
  assert.equal(result.provider, null);
});

test('rejects stale or full Cuttlefish workers', () => {
  const stale = provider({ id: 'cf-stale', type: 'cuttlefish', lastHeartbeatAt: new Date(now - 120_000).toISOString(), capacity: 2, activeSessions: 0 });
  const full = provider({ id: 'cf-full', type: 'cuttlefish', capacity: 1, activeSessions: 1 });
  const result = selectAndroidProvider({ providers: [stale, full], now });
  assert.equal(result.provider, null);
});

test('requires all requested capabilities', () => {
  const result = selectAndroidProvider({
    providers: [provider({ capacity: 2, activeSessions: 0, capabilities: ['browser-stream', 'touch'] })],
    requiredCapabilities: ['browser-stream', 'audio'], now,
  });
  assert.equal(result.provider, null);
});

test('reports quota states without assuming daily renewal', () => {
  assert.equal(getProviderQuotaState(provider({ quotaRemainingMs: 0 }), now), 'exhausted');
  assert.equal(getProviderQuotaState(provider({ quotaRemainingMs: 1_000 }), now), 'available');
  assert.equal(getProviderQuotaState(provider({ quotaRemainingMs: null }), now), 'unmetered-or-unreported');
});
