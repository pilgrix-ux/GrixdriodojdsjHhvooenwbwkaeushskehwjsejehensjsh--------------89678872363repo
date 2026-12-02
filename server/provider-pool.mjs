import { chooseProvider, makeSessionRequest, reserveQuota } from './provider-scheduler.mjs';

const STATE_BY_ACTION = Object.freeze({
  start: 'starting',
  pause: 'paused',
  resume: 'starting',
  stop: 'stopped',
});

const READY_CHECKS = Object.freeze(['bootCompleted', 'adbHealthy', 'storageMounted', 'streamingHealthy']);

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
    const nodeInput = {
      providerId: provider.id,
      externalId: created.externalId,
      label: 'GRIXDroid ' + provider.id + ' Android ' + request.androidVersion,
      // A provider's "running" state is not proof that Android is booted or usable.
      state: 'provisioning',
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
    };

    try {
      const node = await this.registry.upsertProviderNode(nodeInput);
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
        note: 'Provisioned only. A live phone must remain hidden until boot, ADB, persistent storage and streaming checks all pass.',
      };
    } catch (error) {
      // Never leave an untracked machine running when persistence of its registry
      // record or quota ledger fails. Stop it, but do not delete its persistent disk.
      try {
        if (typeof adapter.stop === 'function') await adapter.stop(created.externalId);
        else if (typeof adapter.pause === 'function') await adapter.pause(created.externalId);
      } catch (cleanupError) {
        error.cleanupError = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      }
      try {
        await this.registry.upsertProviderNode({
          ...nodeInput,
          state: 'unhealthy',
          sessionExpiresAt: null,
          resourceSnapshot: {
            ...nodeInput.resourceSnapshot,
            provisioningPersistenceFailure: true,
            failure: error instanceof Error ? error.message : String(error),
          },
        });
      } catch (registryError) {
        error.registryCleanupError = registryError instanceof Error ? registryError.message : String(registryError);
      }
      throw error;
    }
  }

  async markReady(providerId, externalId, handshake = {}) {
    const adapter = this.adapters.get(providerId);
    if (!adapter || !adapter.interactiveAndroid || !adapter.persistentStorage) {
      throw new Error('Provider is not eligible for persistent interactive Android sessions.');
    }
    const missing = READY_CHECKS.filter((key) => handshake[key] !== true);
    if (missing.length) {
      const error = new Error('Android worker handshake is incomplete: ' + missing.join(', ') + '.');
      error.code = 'ANDROID_HANDSHAKE_INCOMPLETE';
      error.missing = missing;
      throw error;
    }
    const current = (await this.registry.listProviders()).find(
      (node) => node.provider_id === providerId && node.external_id === externalId,
    );
    if (!current) throw new Error('Provider node is not registered.');
    if (current.node_state !== 'provisioning' && current.node_state !== 'starting') {
      throw new Error('Only a provisioning provider node can become ready.');
    }
    const capabilities = {
      ...current.capabilities,
      androidBootCompleted: true,
      adbHealthy: true,
      persistentStorageMounted: true,
      streamingHealthy: true,
      verifiedAndroidVersion: String(handshake.androidVersion || current.capabilities?.androidVersion || ''),
      verifiedAt: new Date().toISOString(),
    };
    return this.registry.upsertProviderNode({
      providerId,
      externalId,
      label: current.label,
      state: 'ready',
      sessionExpiresAt: current.session_expires_at,
      capabilities,
      resourceSnapshot: {
        ...current.resource_snapshot,
        workerHandshake: 'passed',
      },
    });
  }

  async markUnhealthy(providerId, externalId, reason) {
    const current = (await this.registry.listProviders()).find(
      (node) => node.provider_id === providerId && node.external_id === externalId,
    );
    if (!current) throw new Error('Provider node is not registered.');
    const adapter = this.adapters.get(providerId);
    if (adapter) {
      try {
        if (typeof adapter.stop === 'function') await adapter.stop(externalId);
        else if (typeof adapter.pause === 'function') await adapter.pause(externalId);
      } catch {
        // Keep the unhealthy record even when provider-side cleanup is unavailable.
      }
    }
    return this.registry.upsertProviderNode({
      providerId,
      externalId,
      label: current.label,
      state: 'unhealthy',
      sessionExpiresAt: null,
      capabilities: current.capabilities,
      resourceSnapshot: {
        ...current.resource_snapshot,
        failure: String(reason || 'Provider health check failed.').slice(0, 500),
        unhealthyAt: new Date().toISOString(),
      },
    });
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
    const expirableStates = new Set(['provisioning', 'starting', 'ready', 'busy']);
    const expired = nodes.filter((node) =>
      expirableStates.has(node.node_state) &&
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
