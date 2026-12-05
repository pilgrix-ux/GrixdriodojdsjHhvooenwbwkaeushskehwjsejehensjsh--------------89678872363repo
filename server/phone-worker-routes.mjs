import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const MAX_FRAME_BYTES = 600 * 1024;
const FRAME_INTERVAL_MS = 450;
const SESSION_RENEW_MS = 25_000;
const VIEW_TOKEN_SECONDS = 90;
const PHONE_TOKEN_SECONDS = 30 * 24 * 60 * 60;

function fail(message, status = 400, code = 'PHONE_WORKER_ERROR') {
  return Object.assign(new Error(message), { status, code });
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function bearer(request) {
  const header = request.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function signToken(secret, claims) {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifyToken(secret, value, expectedScope) {
  if (typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = createHmac('sha256', secret).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!claims || claims.scope !== expectedScope || !claims.sub || !claims.uid ||
        !Number.isInteger(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) return null;
    if (expectedScope === 'phone-publish' && (!claims.sid || typeof claims.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(claims.tokenHash))) return null;
    return claims;
  } catch {
    return null;
  }
}

function allowedOrigin(origin) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return false;
    return url.hostname === 'grixdriod.vercel.app' ||
      (url.hostname.startsWith('grixdriod-') && url.hostname.endsWith('.vercel.app')) ||
      ['localhost', '127.0.0.1'].includes(url.hostname);
  } catch {
    return false;
  }
}

function corsHeaders(request) {
  const origin = request.headers.origin;
  if (!origin) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type',
    'access-control-expose-headers': 'X-Frame-Timestamp',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function json(response, status, value, cors = {}) {
  response.writeHead(status, {
    ...cors,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

async function readBuffer(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw fail('Screen frame is too large. Reduce the capture quality and try again.', 413, 'FRAME_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function errorMessage(error) {
  if (error.status === 401) return 'Your sign-in or phone pairing has expired. Pair the phone again.';
  if (error.status === 403) return 'This request is not allowed from this website.';
  if (error.status === 404) return 'The paired phone or screen frame could not be found.';
  if (error.status === 409) return error.message;
  if (error.status === 413) return error.message;
  if (error.status === 503) return error.message;
  return 'The phone connection could not be completed. Please retry.';
}

export function createPhoneWorkerRoutes({ env = process.env, fetchImpl = fetch, logger = console } = {}) {
  const supabaseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const apiKey = env.SUPABASE_API_KEY || '';
  const signingSecret = env.SUPABASE_SERVICE_ROLE_JWT || env.SUPABASE_API_KEY || '';
  const serviceRoleJwt = env.SUPABASE_SERVICE_ROLE_JWT || '';
  const frames = new Map();
  const heartbeats = new Map();
  const frameWrites = new Map();
  const revokedDevices = new Set();
  const pendingActions = new Map();
  const MAX_PENDING_ACTIONS = 24;
  const ACTION_TTL_MS = 10_000;

  function requireBackend() {
    if (!supabaseUrl || !apiKey || !serviceRoleJwt || signingSecret.length < 32) {
      throw fail('The phone connection service is not fully configured on Railway yet.', 503, 'PHONE_WORKER_NOT_CONFIGURED');
    }
  }

  async function rpc(name, payload) {
    requireBackend();
    let response;
    try {
      response = await fetchImpl(supabaseUrl + '/rest/v1/rpc/' + name, {
        method: 'POST',
        headers: {
          apikey: apiKey,
          authorization: 'Bearer ' + serviceRoleJwt,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
    } catch {
      throw fail('The phone connection database could not be reached.', 503, 'PHONE_DATABASE_UNAVAILABLE');
    }
    const body = await response.text();
    if (!response.ok) {
      logger.error?.('[grixdroid-phone-worker]', 'DATABASE_RPC_FAILED', name, response.status, body.slice(0, 220));
      throw fail(response.status >= 500 ? 'The phone connection database is temporarily unavailable.' : 'The phone pairing request could not be accepted.', response.status >= 500 ? 503 : 400, 'PHONE_DATABASE_ERROR');
    }
    if (!body) return null;
    try { return JSON.parse(body); } catch { return body; }
  }

  async function authenticatedUser(request) {
    requireBackend();
    const token = bearer(request);
    if (!token) throw fail('Sign in to Grixdroid before pairing a phone.', 401, 'AUTH_REQUIRED');
    let response;
    try {
      response = await fetchImpl(supabaseUrl + '/auth/v1/user', {
        headers: { apikey: apiKey, authorization: 'Bearer ' + token },
        cache: 'no-store',
      });
    } catch {
      throw fail('Your sign-in could not be verified right now.', 503, 'AUTH_UNAVAILABLE');
    }
    if (!response.ok) throw fail('Sign in again before pairing your Android phone.', 401, 'AUTH_INVALID');
    const user = await response.json().catch(() => null);
    if (!user || typeof user.id !== 'string') throw fail('Your Grixdroid account could not be verified.', 401, 'AUTH_INVALID');
    return user;
  }

  async function handle(request, url, response) {
    if (!url.pathname.startsWith('/v1/phone/')) return false;
    const origin = request.headers.origin || '';
    if (!allowedOrigin(origin)) {
      json(response, 403, { error: 'This website is not allowed to access the phone connection service.' });
      return true;
    }
    const cors = corsHeaders(request);
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { ...cors, 'cache-control': 'no-store' });
      response.end();
      return true;
    }

    try {
      requireBackend();
      if (request.method === 'POST' && url.pathname === '/v1/phone/pairings') {
        const user = await authenticatedUser(request);
        const code = String(randomInt(10_000_000, 100_000_000));
        const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
        const deviceName = 'Personal Android';
        await rpc('grixdroid_create_phone_pairing', {
          p_user_id: user.id,
          p_code_hash: sha256(code),
          p_device_name: deviceName,
          p_expires_at: expiresAt,
        });
        json(response, 200, { code, expiresAt, expiresInSeconds: 300 }, cors);
        return true;
      }

      if (request.method === 'POST' && url.pathname === '/v1/phone/exchange') {
        const body = await readBuffer(request, 16 * 1024);
        let input;
        try { input = JSON.parse(body.toString('utf8')); } catch { throw fail('Enter the eight-digit pairing code shown in your Grixdroid workspace.'); }
        const pairingCode = String(input?.pairingCode || '').replace(/\s/g, '');
        if (!/^\d{8}$/.test(pairingCode)) throw fail('The pairing code must contain eight digits.');
        const model = String(input?.model || 'Android phone').trim().slice(0, 80) || 'Android phone';
        const manufacturer = String(input?.manufacturer || 'Android').trim().slice(0, 40) || 'Android';
        const androidRelease = String(input?.androidRelease || '').trim().slice(0, 16) || null;
        const deviceName = (manufacturer + ' ' + model).replace(/\s+/g, ' ').trim().slice(0, 40);
        const phoneToken = randomBytes(32).toString('base64url');
        const result = await rpc('grixdroid_exchange_phone_pairing', {
          p_code_hash: sha256(pairingCode),
          p_device_name: deviceName,
          p_manufacturer: manufacturer,
          p_model: model,
          p_android_release: androidRelease,
          p_token_hash: sha256(phoneToken),
        });
        const row = Array.isArray(result) ? result[0] : result;
        if (!row?.device_id || !row?.session_id || !row?.user_id) {
          throw fail('That pairing code has expired or has already been used. Generate a new code on the Grixdroid site.', 401, 'PAIRING_CODE_INVALID');
        }
        const now = Math.floor(Date.now() / 1000);
        const token = signToken(signingSecret, {
          scope: 'phone-publish',
          sub: row.device_id,
          sid: row.session_id,
          uid: row.user_id,
          tokenHash: sha256(phoneToken),
          iat: now,
          exp: now + PHONE_TOKEN_SECONDS,
        });
        json(response, 200, {
          deviceId: row.device_id,
          deviceName,
          token,
          expiresAt: new Date((now + PHONE_TOKEN_SECONDS) * 1000).toISOString(),
          uploadIntervalMs: 500,
        }, cors);
        return true;
      }

      if (request.method === 'GET' && url.pathname === '/v1/phone/devices') {
        const user = await authenticatedUser(request);
        const result = await rpc('grixdroid_list_phone_workers_for_user', { p_user_id: user.id });
        json(response, 200, { devices: Array.isArray(result) ? result : [] }, cors);
        return true;
      }

      if (request.method === 'POST' && url.pathname === '/v1/phone/viewer-token') {
        const user = await authenticatedUser(request);
        const body = await readBuffer(request, 16 * 1024);
        let input;
        try { input = JSON.parse(body.toString('utf8')); } catch { throw fail('A device ID is required.'); }
        const deviceId = String(input?.deviceId || '');
        if (!/^[0-9a-f-]{36}$/i.test(deviceId)) throw fail('The selected phone ID is invalid.');
        const result = await rpc('grixdroid_list_phone_workers_for_user', { p_user_id: user.id });
        const device = (Array.isArray(result) ? result : []).find((item) => item.device_id === deviceId);
        if (!device) throw fail('That phone is not paired to your Grixdroid account.', 404, 'PHONE_NOT_FOUND');
        if (device.session_state !== 'connected' || !device.expires_at || Date.parse(device.expires_at) <= Date.now()) {
          throw fail('Your phone is offline. Open the GRIXDroid Phone Worker app and start screen sharing.', 409, 'PHONE_OFFLINE');
        }
        const now = Math.floor(Date.now() / 1000);
        const token = signToken(signingSecret, {
          scope: 'phone-view',
          sub: device.device_id,
          uid: user.id,
          iat: now,
          exp: now + VIEW_TOKEN_SECONDS,
        });
        json(response, 200, { token, expiresAt: new Date((now + VIEW_TOKEN_SECONDS) * 1000).toISOString() }, cors);
        return true;
      }

      if (request.method === 'POST' && url.pathname === '/v1/phone/actions') {
        const claims = verifyToken(signingSecret, bearer(request), 'phone-view');
        if (!claims) throw fail('The screen-control permission expired. Reconnect the phone viewer.', 401, 'VIEW_TOKEN_EXPIRED');
        const body = await readBuffer(request, 8 * 1024);
        let input;
        try { input = JSON.parse(body.toString('utf8')); } catch { throw fail('A valid phone action is required.'); }
        const devices = await rpc('grixdroid_list_phone_workers_for_user', { p_user_id: claims.uid });
        const owned = (Array.isArray(devices) ? devices : []).some((item) =>
          item.device_id === claims.sub && item.session_state === 'connected' &&
          item.expires_at && Date.parse(item.expires_at) > Date.now()
        );
        if (!owned) throw fail('This phone is no longer connected to your account.', 409, 'PHONE_OFFLINE');
        const type = String(input?.type || '');
        let action;
        if (type === 'tap') {
          const x = Number(input.x); const y = Number(input.y);
          if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) throw fail('Tap coordinates must be between 0 and 1.');
          action = { type, x, y };
        } else if (type === 'swipe') {
          const values = ['x1', 'y1', 'x2', 'y2'].map((key) => Number(input[key]));
          if (values.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) throw fail('Swipe coordinates must be between 0 and 1.');
          action = { type, x1: values[0], y1: values[1], x2: values[2], y2: values[3], durationMs: Math.min(1200, Math.max(100, Math.floor(Number(input.durationMs) || 300))) };
        } else if (type === 'key' && ['BACK', 'HOME', 'RECENTS'].includes(String(input.key || ''))) {
          action = { type, key: String(input.key) };
        } else {
          throw fail('Only tap, swipe, Back, Home and Recent actions are supported.', 400, 'ACTION_NOT_ALLOWED');
        }
        const now = Date.now();
        const queue = (pendingActions.get(claims.sub) || []).filter((item) => item.expiresAt > now);
        if (queue.length >= MAX_PENDING_ACTIONS) throw fail('The phone is receiving too many actions. Try again.', 429, 'ACTION_QUEUE_FULL');
        const command = { id: randomBytes(12).toString('hex'), ...action, expiresAt: now + ACTION_TTL_MS };
        queue.push(command);
        pendingActions.set(claims.sub, queue);
        json(response, 202, { queued: true, commandId: command.id }, cors);
        return true;
      }

      if (request.method === 'GET' && url.pathname === '/v1/phone/commands') {
        const claims = verifyToken(signingSecret, bearer(request), 'phone-publish');
        if (!claims) throw fail('This phone pairing is no longer valid.', 401, 'PHONE_TOKEN_INVALID');
        if (revokedDevices.has(claims.sub)) throw fail('This phone was unpaired.', 401, 'PHONE_SESSION_REVOKED');
        const now = Date.now();
        const queue = (pendingActions.get(claims.sub) || []).filter((item) => item.expiresAt > now);
        const batch = queue.splice(0, 8);
        pendingActions.set(claims.sub, queue);
        json(response, 200, { commands: batch.map(({ expiresAt, ...item }) => item) }, cors);
        return true;
      }

      if (request.method === 'POST' && url.pathname === '/v1/phone/unpair') {
        const user = await authenticatedUser(request);
        const body = await readBuffer(request, 16 * 1024);
        let input;
        try { input = JSON.parse(body.toString('utf8')); } catch { throw fail('A device ID is required.'); }
        const deviceId = String(input?.deviceId || '');
        if (!/^[0-9a-f-]{36}$/i.test(deviceId)) throw fail('The selected phone ID is invalid.');
        const result = await rpc('grixdroid_revoke_phone_worker', { p_device_id: deviceId, p_user_id: user.id });
        if (result !== true) throw fail('That phone could not be unpaired.', 404, 'PHONE_NOT_FOUND');
        revokedDevices.add(deviceId);
        frames.delete(deviceId);
        heartbeats.delete(deviceId);
        frameWrites.delete(deviceId);
        pendingActions.delete(deviceId);
        json(response, 200, { unpaired: true }, cors);
        return true;
      }

      if (request.method === 'POST' && url.pathname === '/v1/phone/frames') {
        const token = bearer(request);
        const claims = verifyToken(signingSecret, token, 'phone-publish');
        if (!claims) throw fail('The phone pairing has expired. Pair this phone again from the Grixdroid site.', 401, 'PHONE_TOKEN_INVALID');
        if (revokedDevices.has(claims.sub)) throw fail('This phone was unpaired. Generate a new code to connect it again.', 401, 'PHONE_SESSION_REVOKED');
        const contentType = String(request.headers['content-type'] || '').toLowerCase();
        if (!contentType.startsWith('image/jpeg')) throw fail('The phone must upload a JPEG screen frame.', 415, 'FRAME_TYPE_INVALID');
        const frame = await readBuffer(request, MAX_FRAME_BYTES);
        if (frame.length < 4 || frame[0] !== 0xff || frame[1] !== 0xd8 || frame[2] !== 0xff) {
          throw fail('The uploaded screen frame was not a valid JPEG image.', 400, 'FRAME_INVALID');
        }
        const now = Date.now();
        const previousWrite = frameWrites.get(claims.sub) || 0;
        if (now - previousWrite < FRAME_INTERVAL_MS) {
          response.writeHead(429, { ...cors, 'retry-after': '1', 'cache-control': 'no-store' });
          response.end();
          return true;
        }
        frameWrites.set(claims.sub, now);

        const lastHeartbeat = heartbeats.get(claims.sub) || 0;
        if (now - lastHeartbeat >= SESSION_RENEW_MS) {
          const active = await rpc('grixdroid_heartbeat_phone_worker', {
            p_token_hash: claims.tokenHash,
            p_stream_state: 'ready',
          });
          if (active !== true) throw fail('This phone session was revoked. Pair the phone again.', 401, 'PHONE_SESSION_REVOKED');
          heartbeats.set(claims.sub, now);
        }

        frames.set(claims.sub, { bytes: frame, at: now });
        response.writeHead(204, { ...cors, 'cache-control': 'no-store' });
        response.end();
        return true;
      }

      if (request.method === 'GET' && url.pathname === '/v1/phone/snapshot') {
        const token = bearer(request);
        const claims = verifyToken(signingSecret, token, 'phone-view');
        if (!claims) throw fail('The screen-view permission expired. Reconnecting…', 401, 'VIEW_TOKEN_EXPIRED');
        const requestedDeviceId = url.searchParams.get('deviceId') || claims.sub;
        if (requestedDeviceId !== claims.sub) throw fail('This screen-view token does not match the selected phone.', 403, 'VIEW_TOKEN_SCOPE');
        const frame = frames.get(claims.sub);
        if (!frame) {
          response.writeHead(204, { ...cors, 'cache-control': 'no-store' });
          response.end();
          return true;
        }
        response.writeHead(200, {
          ...cors,
          'content-type': 'image/jpeg',
          'content-length': String(frame.bytes.length),
          'x-frame-timestamp': String(frame.at),
          'cache-control': 'no-store, no-cache, must-revalidate',
          pragma: 'no-cache',
        });
        response.end(frame.bytes);
        return true;
      }

      json(response, 404, { error: 'Phone worker route not found.' }, cors);
      return true;
    } catch (error) {
      if (error.status >= 500) logger.error?.('[grixdroid-phone-worker]', error.code || 'ERROR', String(error.message || '').slice(0, 220));
      json(response, error.status || 400, {
        error: errorMessage(error),
        code: error.code || 'PHONE_WORKER_ERROR',
      }, cors);
      return true;
    }
  }

  return { handle };
}
