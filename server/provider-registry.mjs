const required = (v, label) => { if (!v) throw new Error(label + ' is required.'); return v; };
const JWT_SHAPE = /^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$/;

async function rpc(config, name, args = {}) {
  const apiKey = required(config.apiKey, 'SUPABASE_API_KEY');
  const headers = {
    apikey: apiKey,
    'content-type': 'application/json',
  };

  // Modern sb_secret_ keys are opaque API keys, not JWTs. Supabase's API gateway
  // exchanges them for a short-lived service-role JWT, so an Authorization
  // header must be omitted. Supplying a placeholder or opaque key as Bearer
  // overrides that gateway authentication and causes PGRST301.
  //
  // Older deployments can still use a real three-part service_role JWT with a
  // legacy anon API key. Ignore malformed legacy values rather than sending
  // them as Bearer credentials.
  const legacyJwt = String(config.serviceRoleJwt || '');
  if (!apiKey.startsWith('sb_secret_') && JWT_SHAPE.test(legacyJwt)) {
    headers.authorization = 'Bearer ' + legacyJwt;
  }

  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const response = await fetchImpl(config.url.replace(/\\/+$/, '') + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers,
    body: JSON.stringify(args),
  });
  const text = await response.text();
  if (!response.ok) throw new Error('Supabase provider registry ' + response.status + ': ' + text.slice(0, 1000));
  return text ? JSON.parse(text) : null;
}

export class ProviderRegistry {
  constructor(config = {}) {
    this.config = {
      url: config.url || process.env.SUPABASE_URL || '',
      apiKey: config.apiKey || process.env.SUPABASE_API_KEY || '',
      serviceRoleJwt: config.serviceRoleJwt || process.env.SUPABASE_SERVICE_ROLE_JWT || '',
      fetchImpl: config.fetchImpl || globalThis.fetch,
    };
  }

  async upsertProviderNode(input) {
    return rpc(this.config, 'grixdroid_provider_upsert_node', {
      p_provider_id: required(input.providerId, 'providerId'),
      p_external_id: required(input.externalId, 'externalId'),
      p_label: input.label || input.externalId,
      p_node_state: input.state || 'unknown',
      p_capabilities: input.capabilities || {},
      p_resource_snapshot: input.resourceSnapshot || {},
      p_session_expires_at: input.sessionExpiresAt || null,
    });
  }

  async listProviders() {
    return rpc(this.config, 'grixdroid_provider_list_nodes');
  }

  async recordUsage(input) {
    return rpc(this.config, 'grixdroid_provider_record_usage', {
      p_provider_id: required(input.providerId, 'providerId'),
      p_vcpu_hours: input.vcpuHours || 0,
      p_memory_gib_hours: input.memoryGibHours || 0,
      p_storage_gib_hours: input.storageGibHours || 0,
      p_egress_gib: input.egressGib || 0,
      p_source: input.source || 'grix-session',
    });
  }
}
