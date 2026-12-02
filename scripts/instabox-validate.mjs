// Read-only InstaBox credential check: GET /v1/machines and GET /v1/usage only.
// Never creates, starts, stops or deletes anything and never prints the API key.
//   INSTABOX_API_KEY=... node scripts/instabox-validate.mjs
import { InstaBoxAdapter } from '../server/provider-adapters.mjs';

if (!process.env.INSTABOX_API_KEY) {
  console.error('INSTABOX_API_KEY is not set; nothing was called.');
  process.exit(2);
}
try {
  const result = await new InstaBoxAdapter().validateCredentials();
  console.log(JSON.stringify(result, null, 2));
  console.log(result.plan.canCreateWithoutSpend
    ? 'Free plan with an open machine slot: one Android test box could be created at no cost.'
    : 'Not creating anything: zero-cost Free plan with an open slot is not proven (' + result.plan.reason + ').');
} catch (error) {
  console.error('InstaBox validation failed:', error.code || error.status || 'error', error.message);
  process.exit(1);
}
