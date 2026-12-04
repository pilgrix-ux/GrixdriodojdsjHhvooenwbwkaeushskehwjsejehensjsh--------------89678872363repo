// Vercel's plain Vite API router supports a single dynamic path segment.
// All phone proxy endpoints are one segment beneath /api/phone-worker/v1/phone/.
import { createPhoneWorkerProxy } from '../../../../server/phone-worker-proxy.mjs';

const handler = createPhoneWorkerProxy();

export default function phoneWorkerEndpoint(req, res) {
  return handler(req, res);
}
