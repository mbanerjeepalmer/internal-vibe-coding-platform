import { mkdir, writeFile } from 'node:fs/promises';
import { d1Exec, provisionDevSession } from './dev-session';
import { hashMachineToken } from '../../src/lib/server/machine-token.ts';

export const WORKSPACE_APP_ID = '00000000-0000-4000-8000-000000000103';
export const WORKSPACE_DEPLOYMENT_ID = '00000000-0000-4000-8000-000000000104';
export const WORKSPACE_INTERRUPTED_DEPLOYMENT_ID = '00000000-0000-4000-8000-000000000107';
export const WORKSPACE_CHEF_TOKEN = `vk_machine_${'B'.repeat(43)}`;
export const WORKSPACE_EXPIRED_TOKEN = `vk_machine_${'C'.repeat(43)}`;

const organisationId = '00000000-0000-4000-8000-000000000101';
const kitchenId = '00000000-0000-4000-8000-000000000102';
const chefId = 'e2e-workspace-chef';

/**
 * Creates a deployment-only App and an ordinary Chef before parallel browser
 * tests start. Direct Wrangler writes during the tests can contend with the
 * local Miniflare D1 connection and produce SQLITE_BUSY.
 */
export async function provisionWorkspaceFixture() {
	const timestamp = new Date().toISOString();
	const [chefTokenHash, expiredTokenHash] = await Promise.all([
		hashMachineToken(WORKSPACE_CHEF_TOKEN),
		hashMachineToken(WORKSPACE_EXPIRED_TOKEN)
	]);
	d1Exec(`DELETE FROM organisations WHERE id = '${organisationId}';`);
	const { cookie } = await provisionDevSession({
		userId: chefId,
		name: 'Workspace Chef',
		email: 'workspace-chef@example.com'
	});
	d1Exec(
		`INSERT INTO organisations (id, name, created_at)
		 VALUES ('${organisationId}', 'Workspace fixture organisation', '${timestamp}');
		 INSERT INTO organisation_memberships (organisation_id, user_id, role, created_at)
		 VALUES ('${organisationId}', 'e2e-dev-chef', 'owner', '${timestamp}'),
		        ('${organisationId}', '${chefId}', 'member', '${timestamp}');
		 INSERT INTO kitchens (id, organisation_id, name, created_at)
		 VALUES ('${kitchenId}', '${organisationId}', 'Workspace fixture Kitchen', '${timestamp}');
		 INSERT INTO kitchen_memberships (kitchen_id, user_id, role, created_at)
		 VALUES ('${kitchenId}', 'e2e-dev-chef', 'head_chef', '${timestamp}'),
		        ('${kitchenId}', '${chefId}', 'chef', '${timestamp}');
		 INSERT INTO apps (
		   id, kitchen_id, name, created_by, git_branch, sandbox_enabled, created_at, updated_at
		 ) VALUES (
		   '${WORKSPACE_APP_ID}', '${kitchenId}', 'Workspace fixture App', 'e2e-dev-chef',
		   'apps/workspace-fixture', 0, '${timestamp}', '${timestamp}'
		 );
		 INSERT INTO app_deployments (
		   id, app_id, kitchen_id, user_id, repository_owner, repository_name,
		   repository_branch, commit_sha, idempotency_key, status, stage,
		   health_status, log, created_at, started_at, finished_at
		 ) VALUES (
		   '${WORKSPACE_DEPLOYMENT_ID}', '${WORKSPACE_APP_ID}', '${kitchenId}', 'e2e-dev-chef',
		   'example', 'fixture', 'main', '${'a'.repeat(40)}', 'fixture-deployment',
		   'succeeded', 'complete', 200, 'fixture deployment', '${timestamp}', '${timestamp}', '${timestamp}'
		 );
		 INSERT INTO app_deployments (
		   id, app_id, kitchen_id, user_id, repository_owner, repository_name,
		   repository_branch, commit_sha, idempotency_key, status, stage,
		   log, created_at, started_at
		 ) VALUES (
		   '${WORKSPACE_INTERRUPTED_DEPLOYMENT_ID}', '${WORKSPACE_APP_ID}', '${kitchenId}', 'e2e-dev-chef',
		   'example', 'fixture', 'main', '${'b'.repeat(40)}', 'interrupted-deployment',
		   'running', 'runner', '', '${timestamp}', '${timestamp}'
		 );
		 INSERT INTO app_deployment_locks (app_id, deployment_id, lease_expires_at)
		 VALUES ('${WORKSPACE_APP_ID}', '${WORKSPACE_INTERRUPTED_DEPLOYMENT_ID}', '2000-01-01T00:00:00.000Z');
		 INSERT INTO machine_credentials (
		   id, app_id, user_id, name, token_hash, scopes, created_at, expires_at
		 ) VALUES
		   ('00000000-0000-4000-8000-000000000105', '${WORKSPACE_APP_ID}', '${chefId}',
		    'Fixture chef credential', '${chefTokenHash}', '[\"deployments:read\",\"deployments:write\"]',
		    '${timestamp}', '2099-01-01T00:00:00.000Z'),
		   ('00000000-0000-4000-8000-000000000106', '${WORKSPACE_APP_ID}', 'e2e-dev-chef',
		    'Fixture expired credential', '${expiredTokenHash}', '[\"deployments:read\"]',
		    '${timestamp}', '2000-01-01T00:00:00.000Z');`
	);

	const authDirectory = new URL('../../playwright/.auth/', import.meta.url);
	await mkdir(authDirectory, { recursive: true });
	await writeFile(new URL('workspace-chef-cookie.json', authDirectory), JSON.stringify(cookie));
}
