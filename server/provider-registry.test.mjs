import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderRegistry } from './provider-registry.mjs';

test('modern Supabase secret API key is sent as apikey without an invalid Bearer override', async () => {
  let request;
  const registry = new ProviderRegistry({
    url: 'https://example.supabase.co',
    apiKey: 'sb_secret_test_server_key',
    serviceRoleJwt: 'replace_with_server_only_service_role_jwt',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, text: async () => '[]' };
    },
  });

  assert.deepEqual(await registry.listProviders(), []);
  assert.equal(request.url, 'https://example.supabase.co/rest/v1/rpc/grixdroid_provider_list_nodes');
  assert.equal(request.options.headers.apikey, 'sb_secret_test_server_key');
  assert.equal(request.options.headers.authorization, undefined);
});

test('legacy API key deployments can still send a well-formed service-role JWT', async () => {
  let request;
  const legacyJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature';
  const registry = new ProviderRegistry({
    url: 'https://example.supabase.co',
    apiKey: 'legacy-anon-key',
    serviceRoleJwt: legacyJwt,
    fetchImpl: async (_url, options) => {
      request = options;
      return { ok: true, status: 200, text: async () => '[]' };
    },
  });

  await registry.listProviders();
  assert.equal(request.headers.apikey, 'legacy-anon-key');
  assert.equal(request.headers.authorization, 'Bearer ' + legacyJwt);
});

test('a malformed legacy JWT is ignored rather than sent to PostgREST', async () => {
  let request;
  const registry = new ProviderRegistry({
    url: 'https://example.supabase.co',
    apiKey: 'legacy-anon-key',
    serviceRoleJwt: 'placeholder-not-a-jwt',
    fetchImpl: async (_url, options) => {
      request = options;
      return { ok: true, status: 200, text: async () => '[]' };
    },
  });

  await registry.listProviders();
  assert.equal(request.headers.authorization, undefined);
});
