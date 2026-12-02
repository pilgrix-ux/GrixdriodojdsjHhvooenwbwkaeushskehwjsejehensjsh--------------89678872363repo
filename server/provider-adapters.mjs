import { randomUUID } from 'node:crypto';

const required = (value, name) => { if (!value) throw new Error(name + ' is required.'); return value; };

async function request(url, { token, method = 'GET', body, headers = {}, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 2000) }; }
  if (!response.ok) {
    const error = new Error(data?.message || data?.error || ('Provider request failed: ' + response.status));
    error.status = response.status;
    error.providerResponse = data;
    throw error;
  }
  return data;
}

export class FreestyleAdapter {
  id = 'freestyle';
  kind = 'kvm';
  interactiveAndroid = true;
  persistentStorage = true;
  supportsPause = true;
  maxSessionSeconds = 5 * 60 * 60;

  constructor({ apiKey = process.env.FREESTYLE_API_KEY, snapshotId = process.env.FREESTYLE_ANDROID_SNAPSHOT_ID, baseUrl = 'https://api.freestyle.sh', fetchImpl } = {}) {
    this.apiKey = apiKey;
    this.snapshotId = snapshotId;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  async create({ deviceId, sessionSeconds = this.maxSessionSeconds, metadata = {} }) {
    required(this.apiKey, 'FREESTYLE_API_KEY');
    required(this.snapshotId, 'FREESTYLE_ANDROID_SNAPSHOT_ID');
    const data = await request(this.baseUrl + '/v5/vms', {
      token: this.apiKey, method: 'POST', fetchImpl: this.fetchImpl,
      body: {
        snapshotId: this.snapshotId,
        slug: 'grix-' + String(deviceId || randomUUID()).slice(0, 24),
        maxRunSeconds: Math.min(this.maxSessionSeconds, sessionSeconds),
        metadata: { app: 'grixdroid', provider: this.id, ...metadata },
        firewall: { rules: [{ action: 'allow', source: {}, destination: { public: true } }] },
      },
    });
    return { externalId: data.vmId || data.id || data.vm?.id, state: data.state || 'starting', raw: data };
  }

  async get(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id), { token: required(this.apiKey, 'FREESTYLE_API_KEY'), fetchImpl: this.fetchImpl }); }
  async start(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id) + '/start', { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'POST', body: {}, fetchImpl: this.fetchImpl }); }
  async pause(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id) + '/pause', { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'POST', body: {}, fetchImpl: this.fetchImpl }); }
  async exec(id, command, timeoutMs = 120000) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id) + '/exec-await', { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'POST', body: { command, timeoutMs }, fetchImpl: this.fetchImpl }); }
  async stop(id) { return this.exec(id, 'sudo poweroff').catch(() => this.get(id)); }
  async delete(id) { return request(this.baseUrl + '/v5/vms/' + encodeURIComponent(id), { token: required(this.apiKey, 'FREESTYLE_API_KEY'), method: 'DELETE', fetchImpl: this.fetchImpl }); }
}

export class InstaBoxAdapter {
  id = 'instabox';
  kind = 'android-container-vm';
  interactiveAndroid = true;
  persistentStorage = true;
  supportsPause = true;
  maxSessionSeconds = 8 * 60 * 60;

  constructor({ apiKey = process.env.INSTABOX_API_KEY, baseUrl = 'https://api.instabox.sh', fetchImpl } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  async create({ deviceId, metadata = {} }) {
    const idempotencyKey = 'grix-create-' + (deviceId || randomUUID());
    const data = await request(this.baseUrl + '/v1/machines', {
      token: required(this.apiKey, 'INSTABOX_API_KEY'),
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: { name: 'grix-' + String(deviceId || randomUUID()).slice(0, 24), template: 'android', metadata: { app: 'grixdroid', ...metadata } },
      fetchImpl: this.fetchImpl,
    });
    return { externalId: data.id || data.machine?.id, state: data.state || 'starting', raw: data };
  }

  async get(id) {
    return request(this.baseUrl + '/v1/machines/' + encodeURIComponent(id), {
      token: required(this.apiKey, 'INSTABOX_API_KEY'), headers: { 'Idempotency-Key': randomUUID() }, fetchImpl: this.fetchImpl,
    });
  }
  async lifecycle(id, action) {
    return request(this.baseUrl + '/v1/machines/' + encodeURIComponent(id) + '/' + action, {
      token: required(this.apiKey, 'INSTABOX_API_KEY'), method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() }, body: {}, fetchImpl: this.fetchImpl,
    });
  }
  async start(id) { return this.lifecycle(id, 'start'); }
  async pause(id) { return this.lifecycle(id, 'suspend'); }
  async resume(id) { return this.lifecycle(id, 'resume'); }
  async stop(id) { return this.lifecycle(id, 'stop'); }
  async exec(id, argv) {
    return request(this.baseUrl + '/v1/machines/' + encodeURIComponent(id) + '/exec', {
      token: required(this.apiKey, 'INSTABOX_API_KEY'), method: 'POST', body: { argv }, fetchImpl: this.fetchImpl,
    });
  }
  async delete(id, confirmName) {
    return request(this.baseUrl + '/v1/machines/' + encodeURIComponent(id), {
      token: required(this.apiKey, 'INSTABOX_API_KEY'), method: 'DELETE',
      headers: { 'Idempotency-Key': randomUUID(), 'X-Confirm-Delete': required(confirmName, 'machine confirmation name or id') },
      fetchImpl: this.fetchImpl,
    });
  }
}

/** GratisVPS is an enrolled-host adapter, not a cloud provisioning API. */
export class GratisVpsAgentAdapter {
  id = 'gratisvps';
  kind = 'enrolled-linux-host';
  interactiveAndroid = false;
  persistentStorage = true;
  supportsPause = false;
  maxSessionSeconds = 5 * 60 * 60;

  constructor({ agentUrl = process.env.GRIXDROID_GRATISVPS_AGENT_URL, token = process.env.GRIXDROID_GRATISVPS_AGENT_TOKEN, fetchImpl } = {}) {
    this.agentUrl = (agentUrl || '').replace(/\/+$/, '');
    this.token = token;
    this.fetchImpl = fetchImpl;
  }
  async health() {
    required(this.agentUrl, 'GRIXDROID_GRATISVPS_AGENT_URL');
    return request(this.agentUrl + '/api/v1/health', { token: required(this.token, 'GRIXDROID_GRATISVPS_AGENT_TOKEN'), fetchImpl: this.fetchImpl });
  }
  async listDevices() {
    required(this.agentUrl, 'GRIXDROID_GRATISVPS_AGENT_URL');
    return request(this.agentUrl + '/api/v1/devices', { token: required(this.token, 'GRIXDROID_GRATISVPS_AGENT_TOKEN'), fetchImpl: this.fetchImpl });
  }
}

export class GitHubEmulyAdapter {
  id = 'github-emuly';
  kind = 'ephemeral-ci';
  interactiveAndroid = false;
  persistentStorage = false;
  supportsPause = false;
  maxSessionSeconds = 6 * 60 * 60;

  constructor({ token = process.env.GITHUB_TOKEN, owner = process.env.GITHUB_OWNER, repo = process.env.GITHUB_REPO, workflow = process.env.GITHUB_EMULY_WORKFLOW || 'emuly.yml', ref = process.env.GITHUB_REF || 'main', fetchImpl } = {}) {
    this.token = token; this.owner = owner; this.repo = repo; this.workflow = workflow; this.ref = ref; this.fetchImpl = fetchImpl;
  }
  async dispatch({ deviceId, inputs = {} }) {
    required(this.token, 'GITHUB_TOKEN'); required(this.owner, 'GITHUB_OWNER'); required(this.repo, 'GITHUB_REPO');
    return request('https://api.github.com/repos/' + this.owner + '/' + this.repo + '/actions/workflows/' + encodeURIComponent(this.workflow) + '/dispatches', {
      token: this.token, method: 'POST', fetchImpl: this.fetchImpl,
      headers: { accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      body: { ref: this.ref, inputs: { grix_device_id: String(deviceId || ''), ...inputs } },
    });
  }
}

export function createProviderAdapters(options = {}) {
  return [
    new FreestyleAdapter(options.freestyle),
    new InstaBoxAdapter(options.instabox),
    new GratisVpsAgentAdapter(options.gratisvps),
    new GitHubEmulyAdapter(options.emuly),
  ];
}
