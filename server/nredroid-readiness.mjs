/** Normalize the enrolled Nredroid agent's end-to-end readiness response for the provider pool. */
export async function checkNredroidAndroid(adapter, externalId) {
  const result = await adapter.verify(externalId);
  const checks = result?.checks && typeof result.checks === 'object' ? result.checks : {};
  const handshake = result?.handshake && typeof result.handshake === 'object' ? result.handshake : {};
  const failed = Array.isArray(result?.failed)
    ? result.failed
    : Object.entries(checks).filter(([, value]) => value?.ok !== true).map(([name]) => name);
  const streamingAdapterReady = adapter?.supportsBrowserStreaming === true &&
    typeof adapter?.streamUrl === 'function' && typeof adapter?.revokeStream === 'function';
  const streamingHealthy = handshake.streamingHealthy === true && streamingAdapterReady;
  if (!streamingHealthy && !failed.includes('streamingHealthy')) failed.push('streamingHealthy');
  return {
    ready: result?.ready === true && failed.length === 0,
    failed,
    checks: { ...checks, streamingHealthy: { ok: streamingHealthy, reason: streamingHealthy ? null : 'nredroid_browser_stream_adapter_not_implemented' } },
    handshake: {
      bootCompleted: handshake.bootCompleted === true,
      adbHealthy: handshake.adbHealthy === true,
      storageMounted: handshake.storageMounted === true,
      streamingHealthy,
      androidVersion: String(handshake.androidVersion || ''),
    },
  };
}
