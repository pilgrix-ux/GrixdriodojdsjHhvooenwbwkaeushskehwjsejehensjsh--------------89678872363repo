import { timingSafeEqual } from 'node:crypto';

const json = (res, status, value) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store, max-age=0');
  res.setHeader('pragma', 'no-cache');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(value));
};

function sameSecret(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length >= 32 && left.length === right.length && timingSafeEqual(left, right);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
  const url = new URL(req.url || '/', 'https://' + (req.headers.host || 'localhost'));
  const expected = process.env.GRIXDROID_PROVIDER_PREFLIGHT_TOKEN || '';
  const supplied = url.searchParams.get('key') || '';
  const expires = Date.parse(process.env.GRIXDROID_PROVIDER_PREFLIGHT_EXPIRES_AT || '');
  if (!sameSecret(supplied, expected) || !Number.isFinite(expires) || Date.now() > expires) {
    return json(res, 404, { error: 'Not found.' });
  }

  const origin = process.env.GRIXDROID_PROVIDER_API_URL || '';
  const token = process.env.GRIXDROID_PROVIDER_SERVICE_TOKEN || '';
  if (!origin.startsWith('https://') || token.length < 32) {
    return json(res, 503, { error: 'Provider connection is not configured.' });
  }

  try {
    const headers = { authorization: 'Bearer ' + token, accept: 'application/json' };
    const [providersResponse, usageResponse] = await Promise.all([
      fetch(new URL('/v1/providers', origin), { headers, cache: 'no-store', signal: AbortSignal.timeout(12000) }),
      fetch(new URL('/v1/instabox/usage', origin), { headers, cache: 'no-store', signal: AbortSignal.timeout(20000) }),
    ]);
    if (!providersResponse.ok || !usageResponse.ok) {
      return json(res, 502, { error: 'The provider API rejected the preflight request.', providerStatus: providersResponse.status, usageStatus: usageResponse.status });
    }
    const [providers, usage] = await Promise.all([providersResponse.json(), usageResponse.json()]);
    return json(res, 200, {
      configuredProviders: (providers.configured || []).map(({ id, enabled, health, maxConcurrent, maxSessionSeconds }) => ({ id, enabled, health, maxConcurrent, maxSessionSeconds })),
      registeredNodeCount: Array.isArray(providers.nodes) ? providers.nodes.length : null,
      instaboxPlan: usage.plan,
      instaboxFacts: usage.facts,
    });
  } catch {
    return json(res, 502, { error: 'Could not reach the provider API.' });
  }
}
