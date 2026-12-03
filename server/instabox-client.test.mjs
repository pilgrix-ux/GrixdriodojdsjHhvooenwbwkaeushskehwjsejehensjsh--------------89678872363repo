import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InstaBoxApiError, createInstaBoxClient, creationNote, failedCheckLabels, formatCountdown, safeStreamUrl, secondsUntil, stateLabel,
} from '../src/instabox-api.ts';

const json = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

function client(handler) {
  const calls = [];
  const api = createInstaBoxClient({
    getToken: async () => 'session-token',
    fetchImpl: async (url, options) => { calls.push({ url, ...options }); return handler(url, options); },
  });
  return { api, calls };
}

test('the client only calls same-origin /api/instabox with a Bearer token and no caching', async () => {
  const { api, calls } = client(() => json({ devices: [], plan: {}, facts: {}, device: {}, ready: true }));
  await api.usage();
  await api.listDevices();
  await api.createDevice('web-1234567890');
  await api.lifecycle('m_' + 'a'.repeat(26), 'pause');
  await api.verify('m_' + 'a'.repeat(26));
  await api.input('m_' + 'a'.repeat(26), { type: 'tap', x: 0.5, y: 0.25 });
  await api.stream('m_' + 'a'.repeat(26));
  await api.revokeStream('m_' + 'a'.repeat(26));
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.url), [
    'GET /api/instabox/usage', 'GET /api/instabox/devices', 'POST /api/instabox/devices',
    'POST /api/instabox/devices/m_' + 'a'.repeat(26) + '/pause', 'POST /api/instabox/devices/m_' + 'a'.repeat(26) + '/verify',
    'POST /api/instabox/devices/m_' + 'a'.repeat(26) + '/input', 'POST /api/instabox/devices/m_' + 'a'.repeat(26) + '/stream', 'DELETE /api/instabox/devices/m_' + 'a'.repeat(26) + '/stream',
  ]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, 'Bearer session-token');
    assert.equal(call.cache, 'no-store');
    assert.equal(call.credentials, 'omit');
    assert.ok(call.url.startsWith('/api/instabox/'), 'never an absolute or Railway URL');
  }
  // The browser sends no provider id and no owner id.
  assert.deepEqual(JSON.parse(calls[2].body), { requestId: 'web-1234567890' });
  assert.deepEqual(JSON.parse(calls[5].body), { type: 'tap', x: 0.5, y: 0.25 });
  assert.deepEqual(JSON.parse(calls[6].body), { viewOnly: false });
});

test('API errors keep the safe message, code and status', async () => {
  const { api } = client(() => json({ error: 'The Free plan machine slot is in use.', code: 'INSTABOX_NOT_FREE_SLOT', retryAfterSeconds: 30 }, 409));
  await assert.rejects(api.createDevice('web-1234567890'), (error) => {
    assert.ok(error instanceof InstaBoxApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'INSTABOX_NOT_FREE_SLOT');
    assert.equal(error.retryAfterSeconds, 30);
    return true;
  });
  const html = client(() => ({ ok: true, status: 200, text: async () => '<!doctype html>' }));
  await assert.rejects(html.api.listDevices(), (error) => error instanceof InstaBoxApiError && /unavailable/.test(error.message));
  const down = createInstaBoxClient({ getToken: async () => 't', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down.usage(), (error) => error.code === 'network');
});

test('only https screen links may be framed', () => {
  assert.equal(safeStreamUrl('https://desktop.example/x?y=1'), 'https://desktop.example/x?y=1');
  for (const bad of ['http://desktop.example/x', 'javascript:alert(1)', 'data:text/html,hi', 'https://user:pw@desktop.example/', '', null, 42]) assert.equal(safeStreamUrl(bad), null);
});

test('stream expiry and labels', () => {
  const now = Date.parse('2026-12-02T10:00:00Z');
  assert.equal(secondsUntil('2026-12-02T10:10:00Z', now), 600);
  assert.equal(secondsUntil('2026-12-02T09:00:00Z', now), 0);
  assert.equal(secondsUntil(null, now), null);
  assert.equal(formatCountdown(605), '10:05');
  assert.equal(stateLabel({ state: 'provisioning', verified: false }), 'Starting, not verified yet');
  assert.equal(stateLabel({ state: 'ready', verified: true }), 'Verified and running');
  assert.deepEqual(failedCheckLabels(['bootCompleted', 'bogus']), ['Android boot']);
  assert.match(creationNote({ canCreate: true }), /\$0/);
  assert.match(creationNote({ canCreate: false, reason: 'plan_not_free' }), /not on the Free plan/);
  assert.match(creationNote({ canCreate: false, reason: 'no_free_machine_slot' }), /slot/);
});

test('browser sources never name the provider URL or service token', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const files = (await readdir(new URL('../src/', import.meta.url))).filter((name) => /\.(ts|css)$/.test(name));
  for (const name of files) {
    const text = await readFile(new URL('../src/' + name, import.meta.url), 'utf8');
    assert.equal(/GRIXDROID_PROVIDER|SERVICE_TOKEN|railway\.app|x-grix-owner-id/i.test(text), false, name + ' must not reference server-only provider settings');
  }
  const proxy = await readFile(new URL('../api/instabox/[...path].mjs', import.meta.url), 'utf8');
  assert.equal(/VITE_GRIXDROID_PROVIDER/.test(proxy), false);
});
