import test from 'node:test';
import assert from 'node:assert/strict';
import { FreestyleAdapter, InstaBoxAdapter, GratisVpsAgentAdapter, GitHubEmulyAdapter } from './provider-adapters.mjs';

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

test('InstaBox creates the documented Android template with idempotency key', async () => {
  const fake = fakeFetch({ id: 'ib-1', state: 'starting' });
  const adapter = new InstaBoxAdapter({ apiKey: 'test', fetchImpl: fake.fetchImpl });
  const result = await adapter.create({ deviceId: 'device-456' });
  assert.equal(result.externalId, 'ib-1');
  assert.equal(JSON.parse(fake.calls[0].options.body).template, 'android');
  assert.ok(fake.calls[0].options.headers['Idempotency-Key']);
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
