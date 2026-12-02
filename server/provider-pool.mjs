import { chooseProvider, makeSessionRequest, reserveQuota } from './provider-scheduler.mjs';

const STATE_BY_ACTION = Object.freeze({
  start: 'starting',
  pause: 'paused',
  resume: 'starting',
  stop: 'stopped',
});

export class DistributedProviderPool {
  constructor({ adapters, registry, providerSnapshots }) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    this.registry = registry;
    this.providerSnapshots = providerSnapshots;
  }

  async provision(input = {}) {
    const request = makeSessionRequest(input);
    const snapshots = await this.providerSnapshots();
    const eligible = snapshots.filter((snapshot) => this.adapters.has(snapshot.id));
    const choice = chooseProvider(eligible, request);
    if (!choice.provider) {
      const error = new Error('No provider can satisfy this Android session within current health, persistence, runtime and quota limits.');
      error.code = 'NO_ELIGIBLE_PROVIDER';
      error.rejected = choice.rejected;
      throw error;
    }

    const provider = choice.provider;
    const adapter = this.adapters.get(provider.id);
    if (typeof adapter.create !== 'function') {
      throw new Error('Selected provider has no VM creation API; it must be enrolled as a worker host first.');
    }

    const reservation = reserveQuota(provider, request);
    const created = await adapter.create({
      deviceId: request.requestId,
      sessionSeconds: request.sessionSeconds,
      metadata: { androidVersion: request.androidVersion, storagePolicy: request.storagePolicy },
    });
    if (!created.externalId) throw new Error('Provider created a machine but returned no external machine identifier.');

    const expiresAt = new Date(Date.now() + request.sessionSeconds * 1000).toISOString();
    const node = await this.registry.upsertProviderNode({
      providerId: provider.id,
      externalId: created.externalId,
      label: 'GRIXDroid ' + provider.id + ' Android ' + request.androidVersion,
      state: created.state === 'running' ? 'ready' : 'provisioning',
      sessionExpiresAt: expiresAt,
      capabilities: {
        interactiveAndroid: adapter.interactiveAndroid,
        persistentStorage: adapter.persistentStorage,
        androidVersion: request.androidVersion,
        deviceModel: request.deviceModel,
        providerKind: adapter.kind,
      },
      resourceSnapshot: {
        vcpus: provider.vcpusPerDevice,
        memoryGiB: provider.memoryGibPerDevice,
        reservation,
        sessionSeconds: request.sessionSeconds,
        providerResponseState: created.state,
      },
    });
    await this.registry.recordUsage({
      providerId: provider.id,
      vcpuHours: reservation.vcpuHours,
      memoryGibHours: reservation.memoryGibHours,
      source: 'reserved-session:' + (request.requestId || created.externalId),
    });
    return {
      providerId: provider.id,
      externalId: created.externalId,
      registryNode: node,
      state: 'provisioning',
      sessionExpiresAt: expiresAt,
      reservation,
      note: 'The machine is provisioned, but do not show a live phone until the Android worker handshake verifies boot, ADB, persistent storage and streaming.',
    };
  }

  async lifecycle(providerId, externalId, action) {
    const adapter = this.adapters.get(providerId);
    if (!adapter) throw new Error('Unknown provider: ' + providerId);
    if (!['start', 'pause', 'resume', 'stop'].includes(action)) throw new Error('Unsupported lifecycle action.');
    const method = action === 'resume' && typeof adapter.resume === 'function' ? 'resume' : action;
    if (typeof adapter[method] !== 'function') throw new Error(providerId + ' does not support ' + action + '.');
    const result = await adapter[method](externalId);
    const current = (await this.registry.listProviders()).find((node) => node.provider_id === providerId && node.external_id === externalId);
    if (current) {
      await this.registry.upsertProviderNode({
        providerId, externalId, label: current.label,
        state: STATE_BY_ACTION[action],
        sessionExpiresAt: action === 'stop' || action === 'pause' ? null : current.session_expires_at,
        capabilities: current.capabilities,
        resourceSnapshot: { ...current.resource_snapshot, lastLifecycleAction: action, lastLifecycleAt: new Date().toISOString() },
      });
    }
    return result;
  }

  async sweepExpired(now = Date.now()) {
    const nodes = await this.registry.listProviders();
    const expired = nodes.filter((node) =>
      node.node_state === 'ready' &&
      node.session_expires_at &&
      Date.parse(node.session_expires_at) <= now
    );
    const results = [];
    for (const node of expired) {
      const adapter = this.adapters.get(node.provider_id);
      if (!adapter) continue;
      const action = typeof adapter.pause === 'function' ? 'pause' : 'stop';
      await this.lifecycle(node.provider_id, node.external_id, action);
      results.push({ providerId: node.provider_id, externalId: node.external_id, action });
    }
    return results;
  }
}
