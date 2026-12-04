// Vercel same-origin proxy for personal Android phone pairing and screen viewing.
// Provider URLs and all service credentials stay on the server; the browser sends only its
// signed-in Supabase access token.
import { createPhoneWorkerProxy } from '../../server/phone-worker-proxy.mjs';

const handler = createPhoneWorkerProxy();

export default function phoneWorkerProxy(req, res) {
  return handler(req, res);
}
