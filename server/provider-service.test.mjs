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
