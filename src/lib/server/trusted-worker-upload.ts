import { prepareStaticAssets, uploadStaticAssets } from './trusted-worker-assets.ts';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parse only a platform-admin configured app-to-isolated-D1 allowlist.
 * Never accept resource IDs from an artifact or an app-controlled sandbox.
 */
export function prototypeD1ForApp(appId: string, configured?: string): string | undefined {
 if (!configured) return undefined;
 if (!uuidPattern.test(appId) || configured.length > 32768) throw new Error('Invalid prototype D1 configuration.');
 let parsed: unknown;
 try { parsed = JSON.parse(configured); } catch { throw new Error('Invalid prototype D1 configuration.'); }
 if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid prototype D1 configuration.');
 const owners = new Map<string, string>();
 let match: string | undefined;
 for (const [app, db] of Object.entries(parsed)) {
  if (!uuidPattern.test(app) || typeof db !== 'string' || !uuidPattern.test(db)) throw new Error('Invalid prototype D1 configuration.');
  const normalApp = app.toLowerCase(), normalDb = db.toLowerCase();
  if (owners.has(normalDb)) throw new Error('Duplicate prototype D1 assignment.');
  owners.set(normalDb, normalApp);
  if (normalApp === appId.toLowerCase()) {
   if (match !== undefined) throw new Error('Duplicate prototype app assignment.');
   match = normalDb;
  }
 }
 return match;
}

/** Check the experimental upload gate before reading artifacts or credentials. */
export function prototypeDeploymentAccess(role: string, enabled?: string): 403 | 503 | null {
	if (role !== 'head_chef') return 403;
	if (enabled !== 'true') return 503;
	return null;
}

export type WorkerArtifact = { entrypoint: string; modules: Record<string, string> };

/** Validates a bounded, code-only artifact. Project config is never forwarded. */
export function validateWorkerArtifact(value: unknown): WorkerArtifact {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid artifact.');
	const candidate = value as { entrypoint?: unknown; modules?: unknown };
	if (typeof candidate.entrypoint !== 'string' || !candidate.modules || typeof candidate.modules !== 'object' || Array.isArray(candidate.modules)) throw new Error('Invalid artifact.');
	const entries = Object.entries(candidate.modules);
	if (entries.length === 0 || entries.length > 64) throw new Error('Invalid module count.');
	let totalBytes = 0;
	for (const [name, source] of entries) {
		// Names become multipart fields; do not permit traversal or metadata collisions.
		if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/[A-Za-z0-9_.-]+\.m?js$|^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.m?js$/.test(name) || name.split('/').some(part => part === '.' || part === '..') || typeof source !== 'string' || !source) throw new Error('Invalid module.');
		totalBytes += new TextEncoder().encode(source).byteLength;
	}
	if (totalBytes > 1_000_000 || !Object.hasOwn(candidate.modules, candidate.entrypoint)) throw new Error('Invalid artifact entrypoint or size.');
	return candidate as WorkerArtifact;
}

/**
 * Prototype only: upload already-built ES modules from the control plane.
 * The caller must authenticate and authorise the app before calling this.
 * No project code, config, dependency or build script runs with credentials.
 *
 * Deliberately not wired to the deployment route: this does not yet handle
 * assets, migrations, app secrets, previews, or existing Workers safely.
 */
export async function uploadPrototypeWorker(
	appId: string,
	artifact: WorkerArtifact | string,
	credentials: { accountId: string; apiToken: string },
	request: typeof fetch = fetch,
	assets?: unknown,
	trustedD1DatabaseId?: string
): Promise<void> {
	// Fixed platform-owned name and separate prototype namespace: callers
	// cannot choose a production worker or override the target via wrangler.
	if (!uuidPattern.test(appId)) {
		throw new Error('Invalid app ID.');
	}
	if (!/^[0-9a-f]{32}$/i.test(credentials.accountId) || !credentials.apiToken) {
		throw new Error('Invalid Cloudflare credentials.');
	}
	if (trustedD1DatabaseId !== undefined && !uuidPattern.test(trustedD1DatabaseId)) throw new Error('Invalid trusted D1 binding.');
	const validated = validateWorkerArtifact(typeof artifact === 'string' ? { entrypoint: 'worker.js', modules: { 'worker.js': artifact } } : artifact);
	const script = `vibe-prototype-${appId.toLowerCase()}`;
	const preparedAssets = assets === undefined ? undefined : await prepareStaticAssets(assets);
	const completion = preparedAssets ? await uploadStaticAssets(credentials.accountId, script, credentials.apiToken, preparedAssets, request) : undefined;
	const form = new FormData();
	const bindings = [ ...(completion ? [{ name: 'ASSETS', type: 'assets' }] : []), ...(trustedD1DatabaseId ? [{ name: 'DB', type: 'd1', database_id: trustedD1DatabaseId }] : []) ];
	const metadata = { main_module: validated.entrypoint, compatibility_date: '2026-08-30', ...(completion ? { assets: { jwt: completion } } : {}), ...(bindings.length ? { bindings } : {}) };
	form.set('metadata', JSON.stringify(metadata));
	for (const [name, source] of Object.entries(validated.modules)) {
		form.set(name, new Blob([source], { type: 'application/javascript+module' }), name);
	}
	const response = await request(`https://api.cloudflare.com/client/v4/accounts/${credentials.accountId}/workers/scripts/${script}`, {
		method: 'PUT',
		headers: { Authorization: `Bearer ${credentials.apiToken}` },
		body: form,
		redirect: 'error'
	});
	// Provider error messages can contain user-controlled input. Do not echo
	// them, the API token, or the module into logs or browser responses.
	if (!response.ok) throw new Error(`Cloudflare Worker upload failed (HTTP ${response.status}).`);
	const body = await response.json() as { success?: boolean };
	if (body.success !== true) throw new Error('Cloudflare Worker upload failed.');
}
