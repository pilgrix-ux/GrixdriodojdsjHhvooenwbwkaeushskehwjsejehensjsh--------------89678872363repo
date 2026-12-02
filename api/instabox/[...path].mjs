// Vercel Function (Node.js runtime): same-origin proxy for the customer InstaBox Android section.
// All logic lives in server/instabox-proxy.mjs. Server-only environment variables (never VITE_):
//   GRIXDROID_PROVIDER_API_URL, GRIXDROID_PROVIDER_SERVICE_TOKEN
// (optional) SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY; they fall back to the VITE_ names, then the public defaults.
import { createInstaBoxProxy } from '../../server/instabox-proxy.mjs';

const handler = createInstaBoxProxy();

export default function instaboxProxy(req, res) {
  return handler(req, res);
}
