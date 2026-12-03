// Vercel Functions route for per-device InstaBox actions.
// Vercel does not route the deeper device-action URL through the one-segment catch-all.
import { createInstaBoxProxy } from '../../../../server/instabox-proxy.mjs';

const handler = createInstaBoxProxy();

export default function instaboxDeviceAction(req, res) {
  return handler(req, res);
}
