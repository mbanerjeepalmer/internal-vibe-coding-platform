import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireExecutiveChef, logAdminAction } from '$lib/server/executive';
import { DeploymentError } from '$lib/server/deployment-errors';
import { GitSourceError, validateCommit } from '$lib/server/git/model';
import { getAppRepository } from '$lib/server/git/control-plane';
import { deploymentView, runRouteDeployment } from '$lib/server/deployment-route';
import { deploymentHttpStatus } from '$lib/server/deployment-service';
import type { DeploymentCredentials } from '$lib/server/worker-deployment';

export const POST: RequestHandler = async (event) => {
	const { db, userId } = await requireExecutiveChef(event);
	const appId = event.params.appId;
	let comment = '';
	let command = 'Deploy';
	let kitchenId: string | null = null;

	try {
		const body = (await event.request.json().catch(() => ({}))) as {
			commit?: unknown;
			comment?: unknown;
			idempotencyKey?: unknown;
		};
		comment = typeof body.comment === 'string' ? body.comment.trim() : '';
		if (!comment) throw new DeploymentError('A comment is required for an executive deployment.', 400, 'COMMENT_REQUIRED');

		let commit: string;
		try {
			commit = validateCommit(String(body.commit ?? ''));
		} catch {
			throw new DeploymentError('Expected a full 40-character Git commit SHA.', 400, 'INVALID_COMMIT');
		}
		command = `Deploy ${commit}`;
		const app = await db
			.prepare('SELECT id, kitchen_id AS kitchenId, subdomain FROM apps WHERE id = ?')
			.bind(appId)
			.first<{ id: string; kitchenId: string; subdomain: string | null }>();
		if (!app) throw new DeploymentError('App not found.', 404, 'NOT_FOUND');
		kitchenId = app.kitchenId;
		const repository = await getAppRepository(db, appId);
		if (!repository) {
			throw new DeploymentError('Link a GitHub repository before deploying this App.', 409, 'SYNC_REQUIRED');
		}
		const credentials: DeploymentCredentials = {
			CLOUDFLARE_API_TOKEN: event.platform?.env.CLOUDFLARE_API_TOKEN ?? '',
			CLOUDFLARE_ACCOUNT_ID: event.platform?.env.CLOUDFLARE_ACCOUNT_ID ?? ''
		};
		if (!credentials.CLOUDFLARE_API_TOKEN || !credentials.CLOUDFLARE_ACCOUNT_ID) {
			throw new DeploymentError('Platform Cloudflare credentials are required.', 503, 'DEPLOY_CREDENTIALS_REQUIRED');
		}

		const result = await runRouteDeployment({
			db,
			platform: event.platform!,
			user: { id: userId },
			gitHubUserId: repository.linkedBy,
			app,
			repository,
			credentials,
			requestOrigin: event.url.origin,
			commit,
			idempotencyKey:
				typeof body.idempotencyKey === 'string' && body.idempotencyKey
					? body.idempotencyKey
					: `executive:${appId}:${commit}`,
			machineCredentialId: null
		});
		await logAdminAction(db, {
			actorId: userId,
			kitchenId,
			appId,
			kind: 'deploy',
			command,
			comment,
			forced: false,
			status: result.record.status === 'succeeded' ? 'ok' : 'error',
			result: JSON.stringify({
				deploymentId: result.record.id,
				status: result.record.status,
				url: result.record.workerUrl,
				errorCode: result.record.errorCode
			})
		});
		return json(deploymentView(result.record), { status: deploymentHttpStatus(result.record) });
	} catch (error) {
		const expected = error instanceof DeploymentError || error instanceof GitSourceError ? error : null;
		await logAdminAction(db, {
			actorId: userId,
			kitchenId,
			appId,
			kind: 'deploy',
			command,
			comment: comment || null,
			forced: false,
			status: 'error',
			result: expected?.message ?? 'Executive deployment failed unexpectedly.'
		});
		if (expected) {
			return json(
				{ success: false, code: expected.code, error: expected.message },
				{ status: expected.status }
			);
		}
		console.error('Executive deployment failed', error && typeof error === 'object' && 'constructor' in error ? error.constructor.name : 'Error');
		return json({ success: false, code: 'API_ERROR', error: 'Executive deployment failed unexpectedly.' }, { status: 500 });
	}
};
