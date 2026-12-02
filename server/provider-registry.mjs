const required = (v, label) => { if (!v) throw new Error(label + ' is required.'); return v; };

async function rpc(config, name, args = {}) {
  const response = await fetch(config.url.replace(/\/+$/, '') + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers: {
      apikey: required(config.apiKey, 'SUPABASE_API_KEY'),
      authorization: 'Bearer ' + required(config.serviceRoleJwt, 'SUPABASE_SERVICE_ROLE_JWT'),
      'content-type': 'application/json',
    },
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
