import { chooseProvider, makeSessionRequest, reserveQuota } from './provider-scheduler.mjs';

const STATE_BY_ACTION = Object.freeze({
  // provider_nodes.node_state has no 'starting' value, and a resumed machine must pass readiness again anyway.
  start: 'provisioning',
  pause: 'paused',
  resume: 'provisioning',
  stop: 'stopped',
});

const READY_CHECKS = Object.freeze(['bootCompleted', 'adbHealthy', 'storageMounted', 'streamingHealthy']);

export class DistributedProviderPool {
  /** readinessChecks: { [providerId]: async (adapter, externalId, options) => { ready, failed, checks, handshake } } */
  constructor({ adapters, registry, providerSnapshots, readinessChecks = {}, now = () => Date.now() }) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    this.registry = registry;
    this.providerSnapshots = providerSnapshots;
    this.readinessChecks = readinessChecks;
    this.now = now;
  }

  async findNode(providerId, externalId) {
    return (await this.registry.listProviders()).find((node) => node.provider_id === providerId && node.external_id === externalId) || null;
  }

  async provision(input = {}) {
    const request = makeSessionRequest(input);
    const snapshots = await this.providerSnapshots();
    const excludedProviders = new Set(Array.isArray(input.excludeProviderIds) ? input.excludeProviderIds : []);
    const eligible = snapshots.filter((snapshot) => this.adapters.has(snapshot.id) && !excludedProviders.has(snapshot.id) && (!input.providerId || snapshot.id === input.providerId));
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

    const expiresAt = new Date(this.now() + request.sessionSeconds * 1000).toISOString();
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
        // Tenant owner: set only by the trusted customer route (validated Supabase user id), never by a browser.
        ...(typeof request.ownerId === 'string' && /^[0-9a-f-]{36}$/i.test(request.ownerId) ? { ownerId: request.ownerId.toLowerCase() } : {}),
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

  /**
   * Replace a failed/exhausted runtime with a new device on a different eligible provider.
   * Android userdata is deliberately not copied between runtimes; the old provider node
   * and its persistent volume remain registered for later recovery/export.
   */
  async failover({ providerId, externalId, ...input } = {}) {
    if (!providerId || !externalId) throw new Error('providerId and externalId are required for failover.');
    const previous = await this.findNode(providerId, externalId);
    if (!previous) throw new Error('The failed provider device is not registered.');
    const ownerId = input.ownerId || previous.capabilities?.ownerId || null;
    const requestId = String(input.requestId || 'failover-' + externalId).slice(0, 100);
    const destination = await this.provision({
      ...input,
      ownerId,
      requestId,
      providerId: undefined,
      excludeProviderIds: [providerId],
      androidVersion: input.androidVersion || previous.capabilities?.androidVersion || '14',
      deviceModel: input.deviceModel || previous.capabilities?.deviceModel || 'generic_x86_64',
      storagePolicy: 'persistent',
    });

    const oldAdapter = this.adapters.get(providerId);
    let oldRuntimePaused = false;
    if (oldAdapter && typeof oldAdapter.pause === 'function') {
      try { await oldAdapter.pause(externalId); oldRuntimePaused = true; } catch { /* Preserve registry + disk even if host is offline. */ }
    }
    const oldNode = await this.registry.upsertProviderNode({
      providerId,
      externalId,
      label: previous.label,
      state: 'cooldown',
      sessionExpiresAt: previous.session_expires_at,
      capabilities: previous.capabilities,
      resourceSnapshot: {
        ...previous.resource_snapshot,
        failover: {
          destinationProviderId: destination.providerId,
          destinationExternalId: destination.externalId,
          oldRuntimePaused,
          dataCopied: false,
          at: new Date(this.now()).toISOString(),
        },
      },
    });
    return {
      ...destination,
      failover: {
        previousProviderId: providerId,
        previousExternalId: externalId,
        previousNode: oldNode,
        oldRuntimePaused,
        dataContinuity: 'reinstall-and-restore-supported-data-only',
        dataCopied: false,
        note: 'The old persistent volume was preserved. Cross-runtime userdata was not copied; restore supported exports/APKs and sign in again where required.',
      },
    };
  }

  async markReady(providerId, externalId, handshake = {}) {
    const adapter = this.adapters.get(providerId);
    if (!adapter || !adapter.interactiveAndroid || !adapter.persistentStorage) {
      throw new Error('Provider is not eligible for persistent interactive Android sessions.');
    }
    if (providerId === 'nredroid' && (adapter.supportsBrowserStreaming !== true ||
        typeof adapter.streamUrl !== 'function' || typeof adapter.revokeStream !== 'function')) {
      const error = new Error('Nredroid cannot become ready until its browser streaming and session-control adapter is implemented and verified.');
      error.code = 'NREDROID_STREAM_ADAPTER_NOT_READY';
      error.status = 503;
      throw error;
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

  /**
   * Run the provider's automatic readiness checks and, only if every one passes, mark the node ready.
   * A failed check leaves nothing ready: the machine is stopped and the node recorded as unhealthy
   * (files are kept), unless failOpen is true, which keeps it provisioning so the caller can retry.
   */
  async verify(providerId, externalId, { failOpen = false, ...options } = {}) {
    const check = this.readinessChecks[providerId];
    if (!check) throw new Error(providerId + ' has no automatic readiness check.');
    const adapter = this.adapters.get(providerId);
    const node = await this.findNode(providerId, externalId);
    if (!node) throw new Error('Provider node is not registered.');
    if (node.node_state === 'unhealthy' || node.node_state === 'disabled') throw new Error('Node is ' + node.node_state + '; resume or re-provision it first.');
    const outcome = await check(adapter, externalId, options);
    if (outcome.ready) {
      const registryNode = await this.markReady(providerId, externalId, outcome.handshake);
      return { ready: true, checks: outcome.checks, registryNode };
    }
    const reason = 'Readiness failed: ' + outcome.failed.map((name) => name + (outcome.checks[name]?.reason ? ' (' + outcome.checks[name].reason + ')' : '')).join(', ');
    if (failOpen) return { ready: false, failed: outcome.failed, checks: outcome.checks, reason, registryNode: node };
    const registryNode = await this.markUnhealthy(providerId, externalId, reason);
    return { ready: false, failed: outcome.failed, checks: outcome.checks, reason, registryNode };
  }

  /**
   * Sync a node's registry state with what the provider reports (idle pause, max-run stop, errors).
   * A running machine is never promoted to ready here; only verify() can do that.
   */
  async reconcile(providerId, externalId) {
    const adapter = this.adapters.get(providerId);
    if (!adapter || typeof adapter.getMachine !== 'function' || typeof adapter.constructor.nodeStateFor !== 'function') {
      throw new Error(providerId + ' does not support state reconciliation.');
    }
    const node = await this.findNode(providerId, externalId);
    if (!node) throw new Error('Provider node is not registered.');
    const machine = await adapter.getMachine(externalId);
    const mapped = adapter.constructor.nodeStateFor(machine.state);
    const keepReady = machine.state === 'running' && (node.node_state === 'ready' || node.node_state === 'busy');
    const state = keepReady ? node.node_state : mapped;
    if (state === node.node_state) return { changed: false, state, machineState: machine.state, registryNode: node };
    const registryNode = await this.registry.upsertProviderNode({
      providerId, externalId, label: node.label, state,
      // Retain the absolute deadline across provider-reported pauses and stops.
      sessionExpiresAt: node.session_expires_at,
      capabilities: node.capabilities,
      resourceSnapshot: { ...node.resource_snapshot, providerState: machine.state, reconciledAt: new Date().toISOString() },
    });
    return { changed: true, state, machineState: machine.state, registryNode };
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
      // An unhealthy node cannot be restarted with a fresh runtime window.
      sessionExpiresAt: current.session_expires_at,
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

    // Reuse the same provider machine and disk. A 2-hour window limits one active run;
    // it is not a lifetime expiry for the device. When a stopped/paused device is opened
    // after its previous window ended, grant a new bounded window instead of forcing a
    // destructive re-provision. Pausing/resuming within a live window keeps its deadline.
    const current = await this.findNode(providerId, externalId);
    if (!current) throw new Error('Provider node is not registered.');
    let sessionExpiresAt = current.session_expires_at || null;
    let renewedWindowSeconds = null;
    if (action === 'start' || action === 'resume') {
      const now = this.now();
      const deadline = Date.parse(sessionExpiresAt || '');
      if (!Number.isFinite(deadline) || deadline <= now) {
        const providerMaximum = Number(adapter.maxSessionSeconds);
        const windowSeconds = Math.max(60, Math.min(2 * 60 * 60,
          Number.isFinite(providerMaximum) && providerMaximum > 0 ? providerMaximum : 2 * 60 * 60));
        sessionExpiresAt = new Date(now + windowSeconds * 1000).toISOString();
        renewedWindowSeconds = windowSeconds;
      }
    }

    const method = action === 'resume' && typeof adapter.resume === 'function' ? 'resume' : action;
    if (typeof adapter[method] !== 'function') throw new Error(providerId + ' does not support ' + action + '.');
    const result = await adapter[method](externalId);
    await this.registry.upsertProviderNode({
      providerId, externalId, label: current.label,
      state: STATE_BY_ACTION[action],
      // This timestamp is refreshed only after an expired session is explicitly started
      // again. No call extends a still-active run or changes/destroys the stored machine disk.
      sessionExpiresAt,
      capabilities: current.capabilities,
      resourceSnapshot: {
        ...current.resource_snapshot,
        ...(renewedWindowSeconds ? { sessionSeconds: renewedWindowSeconds, sessionWindowRenewedAt: new Date(this.now()).toISOString() } : {}),
        lastLifecycleAction: action,
        lastLifecycleAt: new Date(this.now()).toISOString(),
      },
    });
    return result;
  }

  async sweepExpired(now = this.now()) {
    const nodes = await this.registry.listProviders();
    const expirableStates = new Set(['provisioning', 'starting', 'ready', 'busy', 'paused']);
    const expired = nodes.filter((node) =>
      expirableStates.has(node.node_state) &&
      node.session_expires_at &&
      Date.parse(node.session_expires_at) <= now
    );
    const results = [];
    for (const node of expired) {
      const adapter = this.adapters.get(node.provider_id);
      if (!adapter) continue;
      // Stop the session at its original deadline without deleting the machine or persistent data.
      const action = typeof adapter.stop === 'function' ? 'stop' : (typeof adapter.pause === 'function' ? 'pause' : null);
      if (!action) continue;
      try {
        await this.lifecycle(node.provider_id, node.external_id, action);
        results.push({ providerId: node.provider_id, externalId: node.external_id, action, stopped: true });
      } catch (error) {
        // A dead provider API must not leave this expired node looking ready or block later sweep targets.
        // Keep the registry record and persistent storage reference so an operator can recover the disk.
        const reason = String(error instanceof Error ? error.message : error).slice(0, 500);
        let registryUpdated = false;
        try {
          await this.registry.upsertProviderNode({
            providerId: node.provider_id,
            externalId: node.external_id,
            label: node.label,
            state: 'unhealthy',
            sessionExpiresAt: node.session_expires_at,
            capabilities: node.capabilities || {},
            resourceSnapshot: {
              ...(node.resource_snapshot || {}),
              expiryCleanupFailure: reason,
              expiryCleanupFailedAt: new Date(now).toISOString(),
              persistentStoragePreserved: true,
            },
          });
          registryUpdated = true;
        } catch {
          // Preserve the original provider error in the result; the next sweep will retry.
        }
        results.push({ providerId: node.provider_id, externalId: node.external_id, action, stopped: false, registryUpdated, error: reason });
      }
    }
    return results;
  }
}
