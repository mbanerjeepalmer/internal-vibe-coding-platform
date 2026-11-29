// Isolated bundling target only. This Worker exposes no HTTP route and is not
// a deployment target. Production must use an authenticated control-plane.
export { KitchenPiHarness } from '../../src/lib/server/pi/harness';
export default { fetch() { return new Response('Not exposed', { status: 404 }); } };
