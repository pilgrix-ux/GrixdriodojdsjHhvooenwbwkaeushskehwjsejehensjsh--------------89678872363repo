import test from 'node:test';
import assert from 'node:assert/strict';
import { createNredroidWorkerAgent } from './nredroid-worker-agent.mjs';

test('Nredroid worker agent protects host and Docker information with its bearer token', async (t) => {
  const token = 'nredroid-agent-test-secret-at-least-32-characters';
  const { server } = createNredroidWorkerAgent({
    env: { GRIXDROID_NREDROID_AGENT_TOKEN: token },
    logger: { error() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;

  const publicHealth = await fetch(base + '/healthz');
  assert.equal(publicHealth.status, 200);
  assert.deepEqual(await publicHealth.json(), { ok: true, service: 'grixdroid-nredroid-worker' });

  const denied = await fetch(base + '/api/v1/health');
  assert.equal(denied.status, 401);

  const authorized = await fetch(base + '/api/v1/health', { headers: { authorization: 'Bearer ' + token } });
  assert.equal(authorized.status, 200);
  const body = await authorized.json();
  assert.equal(body.provider, 'nredroid');
  assert.equal(typeof body.ok, 'boolean');
  assert.equal(JSON.stringify(body).includes(token), false);
});

test('Nredroid worker agent refuses a missing or short shared secret', () => {
  assert.throws(() => createNredroidWorkerAgent({ env: {} }), /at least 32 characters/);
  assert.throws(() => createNredroidWorkerAgent({ env: { GRIXDROID_NREDROID_AGENT_TOKEN: 'short' } }), /at least 32 characters/);
});
