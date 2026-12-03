import { UUID_RE } from './instabox-customer.mjs';

/**
 * Same-origin proxy for the customer InstaBox experience (served by the Vercel Function in api/instabox/).
 *
 * Browser -> /api/instabox/... (Supabase access token as Bearer)
 *   1. the token is validated by Supabase Auth GET /auth/v1/user with the publishable key (never decoded locally);
 *   2. the route and method must be in a fixed allowlist; bodies are rebuilt from whitelisted fields only;
 *   3. the request is forwarded to the Railway provider API with the server-only service token and the validated
 *      user id in x-grix-owner-id. The browser cannot choose a provider, an upstream URL or the owner.
 * Access is limited to the single account in GRIXDROID_INSTABOX_ALLOWED_USER_ID (InstaBox Free plan: private use only).
 * Nothing here logs tokens, URLs, stream links or upstream bodies.
 */

// Public values, identical to the ones compiled into the browser bundle (a publishable key is not a secret).
const DEFAULT_SUPABASE_URL = 'https://olbqxgnhozafcckcoapx.supabase.co';
const DEFAULT_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_2SBpc33fTryZKwaSc6pl2w_yDZBJ22U';

const MAX_REQUEST_BYTES = 2048;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 4096;
const AUTH_TIMEOUT_MS = 5000;
const MACHINE = 'm_[a-z2-7]{26}';
const UPSTREAM_PREFIX = '/v1/customer/instabox';

const SECURITY_HEADERS = Object.freeze({
  'cache-control': 'no-store, max-age=0',
  pragma: 'no-cache',
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

/** Fixed allowlist: method + path pattern -> upstream path, timeout and body builder. Nothing else is forwarded. */
const ROUTES = [
  { method: 'GET', pattern: new RegExp('^/usage' + String.fromCharCode(36)), upstream: () => '/usage', timeoutMs: 20_000 },
  { method: 'GET', pattern: new RegExp('^/devices' + String.fromCharCode(36)), upstream: () => '/devices', timeoutMs: 20_000 },
  { method: 'POST', pattern: new RegExp('^/devices' + String.fromCharCode(36)), upstream: () => '/devices', timeoutMs: 55_000,
    body: (input) => ({ ...(typeof input.requestId === 'string' ? { requestId: input.requestId } : {}) }) },
  ...['start', 'pause', 'resume', 'stop', 'reconcile'].map((action) => ({
    method: 'POST',
    pattern: new RegExp('^/devices/(' + MACHINE + ')/' + action + String.fromCharCode(36)),
    upstream: (match) => '/devices/' + match[1] + '/' + action,
    timeoutMs: 55_000,
    body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch' + String.fromCharCode(36)), upstream: (match) => '/devices/' + match[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify' + String.fromCharCode(36)), upstream: (match) => '/devices/' + match[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/' + action, timeoutMs: 55_000, body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: () => '/usage', timeoutMs: 20_000 },
  { method: 'GET', pattern: new RegExp('^/devices
    body: (input) => ({ ...(typeof input.requestId === 'string' ? { requestId: input.requestId } : {}) }) },
  ...['start', 'pause', 'resume', 'stop', 'reconcile'].map((action) => ({
    method: 'POST',
    pattern: new RegExp('^/devices/(' + MACHINE + ')/' + action + '$'),
    upstream: (match) => '/devices/' + match[1] + '/' + action,
    timeoutMs: 55_000,
    body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch$'), upstream: (match) => '/devices/' + match[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (match) => '/devices/' + match[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/' + action, timeoutMs: 55_000, body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: () => '/devices', timeoutMs: 20_000 },
  { method: 'POST', pattern: new RegExp('^/devices
    body: (input) => ({ ...(typeof input.requestId === 'string' ? { requestId: input.requestId } : {}) }) },
  ...['start', 'pause', 'resume', 'stop', 'reconcile'].map((action) => ({
    method: 'POST',
    pattern: new RegExp('^/devices/(' + MACHINE + ')/' + action + '$'),
    upstream: (match) => '/devices/' + match[1] + '/' + action,
    timeoutMs: 55_000,
    body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch$'), upstream: (match) => '/devices/' + match[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (match) => '/devices/' + match[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/' + action, timeoutMs: 55_000, body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: () => '/devices', timeoutMs: 55_000,
    body: (input) => ({ ...(typeof input.requestId === 'string' ? { requestId: input.requestId } : {}) }) },
  ...['start', 'pause', 'resume', 'stop', 'reconcile'].map((action) => ({
    method: 'POST',
    pattern: new RegExp('^/devices/(' + MACHINE + ')/' + action + '$'),
    upstream: (match) => '/devices/' + match[1] + '/' + action,
    timeoutMs: 55_000,
    body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch$'), upstream: (match) => '/devices/' + match[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (match) => '/devices/' + match[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (match) => '/devices/' + match[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/' + action, timeoutMs: 55_000, body: () => ({}),
  })),
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/launch
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
), upstream: (m) => '/devices/' + m[1] + '/launch', timeoutMs: 35_000,
    body: (input) => ({ appId: typeof input.appId === 'string' ? input.appId.slice(0, 32) : '' }) },
  // The customer never controls the readiness timeout or failOpen: a slow boot must not stop their machine.
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/verify$'), upstream: (m) => '/devices/' + m[1] + '/verify', timeoutMs: 58_000,
    body: () => ({ failOpen: true, timeoutMs: 45_000 }) },
  { method: 'POST', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream' + String.fromCharCode(36)), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 55_000,
    body: (input) => ({ viewOnly: input.viewOnly === true, ttlSeconds: 600 }) },
  { method: 'DELETE', pattern: new RegExp('^/devices/(' + MACHINE + ')/stream$'), upstream: (m) => '/devices/' + m[1] + '/stream', timeoutMs: 20_000 },
];

const STATUS_MAP = new Map([[200, 200], [202, 202], [400, 400], [403, 403], [404, 404], [409, 409], [413, 400], [429, 429]]);

class ProxyError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function httpsOrigin(value, { allowLocalHttp = false } = {}) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || !url.hostname) return null;
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'https:' || (allowLocalHttp && local && url.protocol === 'http:')) return url.origin;
  } catch { /* invalid */ }
  return null;
}

export function readProxyConfig(env = process.env) {
  const supabaseUrl = httpsOrigin(env.SUPABASE_URL || env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL, { allowLocalHttp: true });
  const publishableKey = String(env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
  const providerOrigin = httpsOrigin(env.GRIXDROID_PROVIDER_API_URL, { allowLocalHttp: true });
  const serviceToken = String(env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '');
  // The Free InstaBox plan is for private testing by one trusted account. Without a valid allowlisted
  // user id the proxy is not configured at all: it never falls back to "every signed-in user".
  const allowedValue = String(env.GRIXDROID_INSTABOX_ALLOWED_USER_ID || '').trim();
  const allowedUserId = UUID_RE.test(allowedValue) ? allowedValue.toLowerCase() : null;
  const configured = Boolean(allowedUserId && supabaseUrl && publishableKey && providerOrigin && serviceToken.length >= 32);
  return { configured, supabaseUrl, publishableKey, providerOrigin, serviceToken, allowedUserId };
}

async function readBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new ProxyError(413, 'request_too_large', 'Request body too large.');
  let raw;
  if (req.body !== undefined && req.body !== null && typeof req.body !== 'string' && !Buffer.isBuffer(req.body)) {
    raw = JSON.stringify(req.body); // already parsed by the platform
  } else if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    raw = Buffer.from(req.body).toString('utf8');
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
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new ProxyError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  const token = header.slice(7).trim();
  if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new ProxyError(401, 'sign_in_required', 'Sign in to continue.');
  return token;
}

export function createInstaBoxProxy({ env = process.env, fetchImpl = globalThis.fetch, logger = console } = {}) {
  const config = readProxyConfig(env);

  async function validateUser(token) {
    let response;
    try {
      response = await fetchImpl(config.supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { apikey: config.publishableKey, authorization: 'Bearer ' + token, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    }
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (!response.ok) throw new ProxyError(503, 'auth_unavailable', 'Sign-in could not be verified. Try again.');
    let user;
    try { user = JSON.parse(await response.text()); } catch { user = null; }
    // The owner id comes only from this validated Supabase response.
    if (!user || typeof user.id !== 'string' || !UUID_RE.test(user.id)) throw new ProxyError(401, 'session_invalid', 'Your session expired. Sign in again.');
    if (user.is_anonymous === true) throw new ProxyError(403, 'account_required', 'A full account is required.');
    // Only the allowlisted account may use InstaBox; the comparison uses the id Supabase returned, never request data.
    if (user.id.toLowerCase() !== config.allowedUserId) {
      throw new ProxyError(403, 'account_not_allowed', 'InstaBox Android is not available for this account.');
    }
    return user.id.toLowerCase();
  }

  async function callProvider(route, match, ownerId, body) {
    const headers = {
      authorization: 'Bearer ' + config.serviceToken,
      'x-grix-owner-id': ownerId,
      accept: 'application/json',
    };
    const init = { method: route.method, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs) };
    if (route.method === 'POST') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(config.providerOrigin + UPSTREAM_PREFIX + route.upstream(match), init);
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ProxyError(504, 'provider_timeout', 'The provider took too long. Try again.');
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = null; }
    const status = STATUS_MAP.get(response.status);
    if (!status || !payload || typeof payload !== 'object') {
      // Includes upstream 401 (bad service token) and 5xx: never forward their text.
      throw new ProxyError(502, 'provider_unavailable', 'The Android provider is unavailable.');
    }
    if (status >= 400) {
      throw new ProxyError(status, typeof payload.code === 'string' ? payload.code.slice(0, 64) : 'provider_error',
        typeof payload.error === 'string' ? payload.error.slice(0, 200) : 'The provider refused the request.',
        Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {});
    }
    return { status, payload };
  }

  function finish(res, status, value, extraHeaders = {}) {
    res.statusCode = status;
    for (const [name, headerValue] of Object.entries({ ...SECURITY_HEADERS, ...extraHeaders })) res.setHeader(name, headerValue);
    res.end(JSON.stringify(value));
  }

  return async function handler(req, res) {
    try {
      if (!config.configured) {
        // Log only presence/validity flags. Never log the provider token, user id or URLs.
        const missing = [];
        if (!config.allowedUserId) missing.push('GRIXDROID_INSTABOX_ALLOWED_USER_ID');
        if (!config.supabaseUrl) missing.push('SUPABASE_URL');
        if (!config.publishableKey) missing.push('SUPABASE_PUBLISHABLE_KEY');
        if (!config.providerOrigin) missing.push('GRIXDROID_PROVIDER_API_URL');
        if (config.serviceToken.length < 32) missing.push('GRIXDROID_PROVIDER_SERVICE_TOKEN');
        logger.error?.('[instabox-proxy] not_configured missing=' + (missing.join(',') || 'unknown'));
        throw new ProxyError(503, 'not_configured', 'InstaBox is not configured on this deployment.');
      }
      const url = new URL(req.url || '/', 'http://localhost');
      const prefix = '/api/instabox';
      if (!url.pathname.startsWith(prefix + '/') || /%|\/\/|\.\./.test(url.pathname)) throw new ProxyError(404, 'not_found', 'Not found.');
      const rest = url.pathname.slice(prefix.length);
      const candidates = ROUTES.map((route) => ({ route, match: rest.match(route.pattern) })).filter((entry) => entry.match);
      if (!candidates.length) throw new ProxyError(404, 'not_found', 'Not found.');
      const selected = candidates.find((entry) => entry.route.method === req.method);
      if (!selected) throw new ProxyError(405, 'method_not_allowed', 'Method not allowed.', { allow: [...new Set(candidates.map((entry) => entry.route.method))].join(', ') });

      const origin = req.headers.origin;
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* invalid */ }
        if (!originHost || originHost !== req.headers.host) throw new ProxyError(403, 'cross_origin', 'Cross-origin requests are not allowed.');
      }
      const token = bearerToken(req);
      const input = selected.route.method === 'POST' ? await readBody(req) : {};
      const ownerId = await validateUser(token);
      const body = selected.route.body ? selected.route.body(input) : undefined;
      const result = await callProvider(selected.route, selected.match, ownerId, body);
      finish(res, result.status, result.payload);
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        logger.error?.('[instabox-proxy] internal_error');
        return finish(res, 500, { error: 'Unexpected error.', code: 'internal_error' });
      }
      if (error.status >= 500) logger.error?.('[instabox-proxy]', error.code);
      const { allow, ...extra } = error.extra;
      finish(res, error.status, { error: error.message, code: error.code, ...extra }, allow ? { allow } : {});
    }
  };
}
