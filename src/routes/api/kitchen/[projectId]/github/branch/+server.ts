import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';
import { effectiveKitchenSecrets } from '$lib/server/secrets';
import { createGitHubBranch } from '$lib/server/github-branch';
import { validBranch } from '$lib/server/github-pull-request';

/** Creates a remote branch only; does not change the sandbox workspace. */
export const POST: RequestHandler = async (event) => {
	const { db, app } = await requireAppAccess(event);
	if (app.role !== 'head_chef') throw error(403, 'Only a Head Chef can create a GitHub branch.');
	const length = Number(event.request.headers.get('content-length') ?? 0);
	if (!Number.isFinite(length) || length > 4096) throw error(413, 'Request is too large.');
	const reader = event.request.body?.getReader();
	if (!reader) throw error(400, 'Missing branch details.');
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 4096) { await reader.cancel(); throw error(413, 'Request is too large.'); }
			chunks.push(value);
		}
	} finally { reader.releaseLock(); }
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
	let input: Record<string, unknown>;
	try { input = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw error(400, 'Invalid JSON.'); }
	if (!input || typeof input !== 'object' || typeof input.repository !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/.test(input.repository) || typeof input.base !== 'string' || typeof input.name !== 'string' || !validBranch(input.base) || !validBranch(input.name) || input.base === input.name) throw error(400, 'Choose a repository and two different valid branch names.');
	const tokenRow = await db.prepare("SELECT agent_visible AS agentVisible FROM secrets WHERE kitchen_id = ? AND name = 'GITHUB_TOKEN'")
		.bind(app.kitchenId).first<{ agentVisible: number }>();
	if (!tokenRow || tokenRow.agentVisible) throw error(400, 'Set a Kitchen GITHUB_TOKEN with agent access turned off.');
	const token = (await effectiveKitchenSecrets(db, app.kitchenId, event.platform?.env.SECRET_ENCRYPTION_KEY)).GITHUB_TOKEN;
	if (!token || /[\r\n]/.test(token)) throw error(503, 'The GitHub token is invalid.');
	try { return json(await createGitHubBranch(input.repository, input.base, input.name, token), { status: 201 }); }
	catch (e) {
		const message = e instanceof Error && /^GitHub (could not|returned an invalid)/.test(e.message) ? e.message : 'GitHub request failed. Check access or try again later.';
		throw error(502, message);
	}
};
