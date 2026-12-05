import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createPhoneWorkerRoutes } from './phone-worker-routes.mjs';

const deviceId = '12345678-1234-4234-8234-123456789012';
const sessionId = '22345678-1234-4234-8234-123456789012';
const userId = '32345678-1234-4234-8234-123456789012';

async function startService(fetchImpl) {
  const routes = createPhoneWorkerRoutes({
    env: {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_API_KEY: 'test-publishable-api-key',
      SUPABASE_SERVICE_ROLE_JWT: 'server-only-service-role-secret-with-more-than-32-bytes',
    },
    fetchImpl,
    logger: { error() {} },
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://localhost');
    void routes.handle(request, url, response).then((handled) => {
      if (!handled && !response.headersSent) {
        response.writeHead(404);
        response.end();
      }
    }).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = 'http://127.0.0.1:' + address.port;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

function supabaseMock() {
  const calls = [];
  let phoneTokenHash = '';
  const device = {
    device_id: deviceId,
    device_name: 'TECNO Spark 30C',
    manufacturer: 'TECNO',
    model: 'KL5',
    android_release: '14',
    state: 'running',
    stream_state: 'ready',
    session_id: sessionId,
    session_state: 'connected',
    expires_at: new Date(Date.now() + 90_000).toISOString(),
    last_seen_at: new Date().toISOString(),
  };
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/auth/v1/user') {
      return new Response(JSON.stringify({ id: userId }), { status: 200 });
    }
    const rpcName = url.pathname.split('/').pop();
    const body = JSON.parse(String(init.body || '{}'));
    calls.push({ rpcName, body });
    if (rpcName === 'grixdroid_exchange_phone_pairing') {
      phoneTokenHash = body.p_token_hash;
      return new Response(JSON.stringify([{ device_id: deviceId, session_id: sessionId, user_id: userId }]), { status: 200 });
    }
    if (rpcName === 'grixdroid_list_phone_workers_for_user') {
      return new Response(JSON.stringify([device]), { status: 200 });
    }
    if (rpcName === 'grixdroid_revoke_phone_worker') return new Response('true', { status: 200 });
    if (rpcName === 'grixdroid_heartbeat_phone_worker') {
      assert.equal(body.p_token_hash, phoneTokenHash);
      return new Response('true', { status: 200 });
    }
    return new Response('null', { status: 200 });
  };
  return { fetchImpl, calls };
}

test('phone pairing creates a short-lived one-time code and stores only its hash', async (t) => {
  const mock = supabaseMock();
  const service = await startService(mock.fetchImpl);
  t.after(service.close);

  const response = await fetch(service.base + '/v1/phone/pairings', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-user-session', Origin: 'https://grixdriod.vercel.app' },
    body: '{}',
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.match(payload.code, /^\d{8}$/);
  assert.ok(Date.parse(payload.expiresAt) > Date.now());
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://grixdriod.vercel.app');

  const createCall = mock.calls.find((call) => call.rpcName === 'grixdroid_create_phone_pairing');
  assert.ok(createCall);
  assert.equal(createCall.body.p_code_hash, createHash('sha256').update(payload.code).digest('hex'));
  assert.notEqual(createCall.body.p_code_hash, payload.code);
});

test('paired phone uploads a JPEG and only its owner can request a scoped viewer token', async (t) => {
  const mock = supabaseMock();
  const service = await startService(mock.fetchImpl);
  t.after(service.close);

  const exchange = await fetch(service.base + '/v1/phone/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pairingCode: '12345678',
      manufacturer: 'TECNO',
      model: 'KL5',
      androidRelease: '14',
    }),
  });
  assert.equal(exchange.status, 200);
  const paired = await exchange.json();
  assert.equal(paired.deviceId, deviceId);
  assert.ok(paired.token.length > 30);

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const upload = await fetch(service.base + '/v1/phone/frames', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + paired.token, 'Content-Type': 'image/jpeg' },
    body: jpeg,
  });
  assert.equal(upload.status, 204);
  assert.ok(mock.calls.some((call) => call.rpcName === 'grixdroid_heartbeat_phone_worker'));

  const viewer = await fetch(service.base + '/v1/phone/viewer-token', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-user-session', 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId }),
  });
  assert.equal(viewer.status, 200);
  const viewerPayload = await viewer.json();

  const tap = await fetch(service.base + '/v1/phone/actions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + viewerPayload.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'tap', x: 0.4, y: 0.6 }),
  });
  assert.equal(tap.status, 202);

  const commands = await fetch(service.base + '/v1/phone/commands', {
    headers: { Authorization: 'Bearer ' + paired.token },
  });
  assert.equal(commands.status, 200);
  assert.deepEqual((await commands.json()).commands.map(({ type, x, y }) => ({ type, x, y })), [
    { type: 'tap', x: 0.4, y: 0.6 },
  ]);

  const snapshot = await fetch(service.base + '/v1/phone/snapshot?deviceId=' + deviceId, {
    headers: { Authorization: 'Bearer ' + viewerPayload.token },
  });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(new Uint8Array(await snapshot.arrayBuffer()), jpeg);

  const unpair = await fetch(service.base + '/v1/phone/unpair', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-user-session', 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId }),
  });
  assert.equal(unpair.status, 200);

  const blockedUpload = await fetch(service.base + '/v1/phone/frames', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + paired.token, 'Content-Type': 'image/jpeg' },
    body: jpeg,
  });
  assert.equal(blockedUpload.status, 401);

  const emptySnapshot = await fetch(service.base + '/v1/phone/snapshot?deviceId=' + deviceId, {
    headers: { Authorization: 'Bearer ' + viewerPayload.token },
  });
  assert.equal(emptySnapshot.status, 204);
});

test('phone worker endpoints reject unauthenticated access and restrict origins', async (t) => {
  const mock = supabaseMock();
  const service = await startService(mock.fetchImpl);
  t.after(service.close);

  const unauthenticated = await fetch(service.base + '/v1/phone/devices');
  assert.equal(unauthenticated.status, 401);

  const deniedOrigin = await fetch(service.base + '/v1/phone/pairings', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-user-session', Origin: 'https://not-grix.example' },
    body: '{}',
  });
  assert.equal(deniedOrigin.status, 403);
});
