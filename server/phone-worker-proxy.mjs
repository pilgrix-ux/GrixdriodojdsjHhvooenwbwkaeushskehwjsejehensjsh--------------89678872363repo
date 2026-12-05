const DEFAULT_SUPABASE_URL = 'https://olbqxgnhozafcckcoapx.supabase.co';
const DEFAULT_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_2SBpc33fTryZKwaSc6pl2w_yDZBJ22U';
const PREFIX = '/api/phone-worker';
const UPSTREAM_PREFIX = '/v1/phone';
const MAX_REQUEST_BYTES = 4096;
const MAX_FRAME_BYTES = 1024 * 1024;
const SECURITY_HEADERS = {
  'cache-control': 'no-store, max-age=0',
  pragma: 'no-cache',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

class ProxyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function httpsOrigin(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function readPhoneProxyConfig(env = process.env) {
  return {
    supabaseUrl: httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL),
    publishableKey: String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim(),
    providerOrigin: httpsOrigin(env.GRIXDROID_PROVIDER_API_URL),
  };
}

function bearer(req) {
  const value = req.headers.authorization;
  if (typeof value !== 'string' || !value.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = value.slice(7).trim();
  if (!token || token.length > 4096 || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

async function readJsonBody(req) {
  let raw = '';
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) raw = Buffer.from(req.body).toString('utf8');
    else raw = JSON.stringify(req.body);
  } else {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
      chunks.push(chunk);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }
  if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  if (!raw.trim()) return {};
  let value;
  try { value = JSON.parse(raw); } catch { throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProxyError(400, 'invalid_json', 'Request body must be an object.');
  return value;
}

function sendJson(res, status, value, extra = {}) {
  res.statusCode = status;
  for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra })) {
    res.setHeader(name, value);
  }
  res.end(JSON.stringify(value));
}

export function createPhoneWorkerProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readPhoneProxyConfig(env);
  async function validateUser(token) {
    if (!config.supabaseUrl || !config.publishableKey) throw new ProxyError(503, 'auth_not_configured', 'Sign-in verification is not configured.');
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    const user = await response.json().catch(() => null);
    if (!user || typeof user.id !== 'string' || user.is_anonymous === true) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
  }

  return async function handler(req, res) {
    try {
      if (!config.providerOrigin) throw new ProxyError(503, 'provider_not_configured', 'The phone connection service is not configured on this deployment.');
      const url = new URL(req.url || '/', 'http://localhost');
      if (!url.pathname.startsWith(PREFIX + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const path = url.pathname.slice(PREFIX.length);
      const allowed = new Set([
        'POST /v1/phone/pairings',
        'GET /v1/phone/devices',
        'POST /v1/phone/viewer-token',
        'POST /v1/phone/unpair',
        'POST /v1/phone/actions',
        'GET /v1/phone/commands',
        'GET /v1/phone/snapshot',
      ]);
      if (!allowed.has(req.method + ' ' + path)) throw new ProxyError(404, 'not_found', 'Not found.');
      if (req.headers.origin) {
        let origin;
        try { origin = new URL(req.headers.origin); } catch { throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.'); }
        if (origin.host !== req.headers.host || !['https:', 'http:'].includes(origin.protocol)) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      if (path === '/v1/phone/snapshot') {
        const deviceId = url.searchParams.get('deviceId') || '';
        if (!/^[0-9a-f-]{36}$/i.test(deviceId) || [...url.searchParams.keys()].some((key) => key !== 'deviceId' && key !== 't')) {
          throw new ProxyError(400, 'invalid_device_id', 'A valid device ID is required.');
        }
      }
      // Pairing, device-list and device-action endpoints do not consume query parameters.
      // Ignore them rather than rejecting valid routed requests. The upstream URL below is
      // built from the allowlisted path only, so caller-supplied query values are never forwarded.

      const token = bearer(req);
      // Snapshot/actions use a short-lived owner-scoped viewer token; commands use the paired
      // phone's publisher token. The provider verifies each token and its scope.
      if (!['/v1/phone/snapshot', '/v1/phone/actions', '/v1/phone/commands'].includes(path)) await validateUser(token);
      let body;
      if (req.method === 'POST') {
        const input = await readJsonBody(req);
        if (path === '/v1/phone/viewer-token' || path === '/v1/phone/unpair') {
          if (!/^[0-9a-f-]{36}$/i.test(String(input.deviceId || ''))) throw new ProxyError(400, 'invalid_device_id', 'A valid device ID is required.');
          body = { deviceId: input.deviceId };
        } else if (path === '/v1/phone/actions') {
          body = input;
        } else {
          body = {};
        }
      }
      const target = config.providerOrigin + path + (path === '/v1/phone/snapshot' ? '?deviceId=' + encodeURIComponent(url.searchParams.get('deviceId')) : '');
      let upstream;
      try {
        upstream = await fetchImpl(target, {
          method: req.method,
          headers: {
            authorization: 'Bearer ' + token,
            ...(body ? { 'content-type': 'application/json' } : {}),
            accept: path === '/v1/phone/snapshot' ? 'image/jpeg' : 'application/json',
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new ProxyError(503, 'provider_unavailable', 'The phone connection service is temporarily unavailable.');
      }

      if (path === '/v1/phone/snapshot' && upstream.status === 200) {
        const type = upstream.headers.get('content-type') || '';
        if (!type.toLowerCase().startsWith('image/jpeg')) throw new ProxyError(502, 'invalid_frame', 'The phone returned an invalid screen frame.');
        const bytes = Buffer.from(await upstream.arrayBuffer());
        if (!bytes.length || bytes.length > MAX_FRAME_BYTES) throw new ProxyError(502, 'invalid_frame', 'The phone screen frame was not valid.');
        res.statusCode = 200;
        for (const [name, value] of Object.entries({
          ...SECURITY_HEADERS,
          'content-type': 'image/jpeg',
          'content-length': String(bytes.length),
          'x-frame-timestamp': upstream.headers.get('x-frame-timestamp') || '',
        })) res.setHeader(name, value);
        res.end(bytes);
        return;
      }
      if (path === '/v1/phone/snapshot' && upstream.status === 204) {
        res.statusCode = 204;
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
        res.end();
        return;
      }
      const responseText = (await upstream.text()).slice(0, 16 * 1024);
      let payload = null;
      try { payload = JSON.parse(responseText); } catch { payload = null; }
      if (!upstream.ok) {
        const status = [400, 401, 403, 404, 409, 413, 429, 503].includes(upstream.status) ? upstream.status : 502;
        const error = status === 502 ? 'The phone connection service is temporarily unavailable.' :
          (typeof payload?.error === 'string' ? payload.error.slice(0, 220) : 'The phone connection request failed.');
        throw new ProxyError(status, typeof payload?.code === 'string' ? payload.code.slice(0, 80) : 'phone_worker_error', error);
      }
      if (!payload || typeof payload !== 'object') throw new ProxyError(502, 'invalid_response', 'The phone connection service returned an invalid response.');
      sendJson(res, upstream.status, payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[phone-worker-proxy] internal_error');
        return sendJson(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[phone-worker-proxy]', error.code);
      sendJson(res, error.status, { error: error.message, code: error.code });
    }
  };
}
