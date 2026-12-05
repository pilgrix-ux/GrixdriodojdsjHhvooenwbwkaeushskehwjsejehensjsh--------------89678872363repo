import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createPhoneWorkerProxy } from './phone-worker-proxy.mjs';

const userId = '32345678-1234-4234-8234-123456789012';

async function startProxy(fetchImpl) {
  const handler = createPhoneWorkerProxy({
    env: {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: 'public-test-key',
      GRIXDROID_PROVIDER_API_URL: 'https://provider.example',
      GRIXDROID_PROVIDER_SERVICE_TOKEN: 'this-server-side-variable-is-not-forwarded',
    },
    fetchImpl,
    logger: { error() {} },
  });
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { base: 'http://127.0.0.1:' + address.port, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('phone workspace proxy verifies the user and forwards only an allowlisted same-origin request', async (t) => {
  const calls = [];
  const service = await startProxy(async (url, init = {}) => {
    const parsed = new URL(String(url));
    calls.push({ url: parsed.toString(), init });
    if (parsed.pathname === '/auth/v1/user') return new Response(JSON.stringify({ id: userId }), { status: 200 });
    if (parsed.pathname === '/v1/phone/pairings') return new Response(JSON.stringify({ code: '12345678', expiresAt: new Date(Date.now() + 300000).toISOString() }), { status: 200 });
    return new Response('{}', { status: 200 });
  });
  t.after(service.close);

  const response = await fetch(service.base + '/api/phone-worker/v1/phone/pairings', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-session-token', Origin: service.base },
    body: '{}',
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).code, '12345678');
  const upstream = calls.find((call) => new URL(call.url).pathname === '/v1/phone/pairings');
  assert.ok(upstream);
  assert.equal(upstream.init.headers.authorization, 'Bearer user-session-token');
  assert.equal(upstream.init.headers['x-grix-owner-id'], undefined);
  assert.equal(upstream.init.headers.authorization.includes('service-token'), false);
  assert.equal(upstream.url, 'https://provider.example/v1/phone/pairings');
});

test('phone workspace proxy blocks cross-origin and unapproved routes', async (t) => {
  const service = await startProxy(async () => new Response('{}', { status: 200 }));
  t.after(service.close);
  const crossOrigin = await fetch(service.base + '/api/phone-worker/v1/phone/devices', {
    headers: { Authorization: 'Bearer x', Origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);
  const unapproved = await fetch(service.base + '/api/phone-worker/v1/phone/frames', {
    method: 'POST',
    headers: { Authorization: 'Bearer x', Origin: service.base },
    body: '{}',
  });
  assert.equal(unapproved.status, 404);
});

test('screen snapshot uses the short-lived viewer token and returns the JPEG without a Supabase user lookup', async (t) => {
  const calls = [];
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const service = await startProxy(async (url, init = {}) => {
    const parsed = new URL(String(url));
    calls.push({ path: parsed.pathname, init });
    if (parsed.pathname === '/auth/v1/user') {
      return new Response(JSON.stringify({ id: userId }), { status: 200 });
    }
    if (parsed.pathname === '/v1/phone/snapshot') {
      assert.equal(init.headers.authorization, 'Bearer short-lived-phone-view-token');
      return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg', 'x-frame-timestamp': String(Date.now()) } });
    }
    return new Response('{}', { status: 200 });
  });
  t.after(service.close);

  const response = await fetch(service.base + '/api/phone-worker/v1/phone/snapshot?deviceId=12345678-1234-4234-8234-123456789012&t=123', {
    headers: { Authorization: 'Bearer short-lived-phone-view-token', Origin: service.base },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), jpeg);
  assert.equal(calls.some((call) => call.path === '/auth/v1/user'), false);
  assert.equal(calls.filter((call) => call.path === '/v1/phone/snapshot').length, 1);
});


test('phone proxy ignores unused pairing query parameters without forwarding them upstream', async (t) => {
  const calls = [];
  const service = await startProxy(async (url, init = {}) => {
    const parsed = new URL(String(url));
    calls.push({ url: parsed.toString(), init });
    if (parsed.pathname === '/auth/v1/user') return new Response(JSON.stringify({ id: userId }), { status: 200 });
    if (parsed.pathname === '/v1/phone/pairings') {
      return new Response(JSON.stringify({ code: '87654321', expiresAt: new Date(Date.now() + 300000).toISOString() }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  t.after(service.close);

  const response = await fetch(service.base + '/api/phone-worker/v1/phone/pairings?endpoint=pairings&route=phone', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-session-token', Origin: service.base },
    body: '{}',
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).code, '87654321');
  const upstream = calls.find((call) => new URL(call.url).pathname === '/v1/phone/pairings');
  assert.ok(upstream);
  assert.equal(upstream.url, 'https://provider.example/v1/phone/pairings');
});


test('phone proxy forwards viewer-scoped actions and publisher command polling without a Supabase user lookup', async (t) => {
  const calls = [];
  const service = await startProxy(async (url, init = {}) => {
    const parsed = new URL(String(url));
    calls.push({ path: parsed.pathname, init });
    if (parsed.pathname === '/v1/phone/actions') {
      return new Response(JSON.stringify({ queued: true }), { status: 202 });
    }
    if (parsed.pathname === '/v1/phone/commands') {
      return new Response(JSON.stringify({ commands: [] }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  t.after(service.close);

  const action = await fetch(service.base + '/api/phone-worker/v1/phone/actions', {
    method: 'POST',
    headers: { Authorization: 'Bearer short-lived-view-token', Origin: service.base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'tap', x: 0.25, y: 0.75 }),
  });
  assert.equal(action.status, 202);
  assert.deepEqual(await action.json(), { queued: true });
  const commands = await fetch(service.base + '/api/phone-worker/v1/phone/commands', {
    headers: { Authorization: 'Bearer paired-phone-token', Origin: service.base },
  });
  assert.equal(commands.status, 200);
  assert.deepEqual(await commands.json(), { commands: [] });
  assert.equal(calls.some((call) => call.path === '/auth/v1/user'), false);
  const forwardedAction = calls.find((call) => call.path === '/v1/phone/actions');
  assert.ok(forwardedAction);
  assert.equal(forwardedAction.init.headers.authorization, 'Bearer short-lived-view-token');
  assert.equal(forwardedAction.init.body, JSON.stringify({ type: 'tap', x: 0.25, y: 0.75 }));
  const forwardedCommands = calls.find((call) => call.path === '/v1/phone/commands');
  assert.ok(forwardedCommands);
  assert.equal(forwardedCommands.init.headers.authorization, 'Bearer paired-phone-token');
});
