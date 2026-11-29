// Local-only composition of the built SvelteKit Worker and experimental DO.
// Never use this entry point with production routes or data.
import app from '../../.svelte-kit/cloudflare/_worker.js';
export { WorkspaceSandbox } from './workspace';
export default app;
