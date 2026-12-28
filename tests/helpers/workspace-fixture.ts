import { mkdir, writeFile } from 'node:fs/promises';
import { d1Exec, provisionDevSession } from './dev-session';

export const WORKSPACE_APP_ID = '00000000-0000-4000-8000-000000000103';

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
		 );`
	);

	const authDirectory = new URL('../../playwright/.auth/', import.meta.url);
	await mkdir(authDirectory, { recursive: true });
	await writeFile(new URL('workspace-chef-cookie.json', authDirectory), JSON.stringify(cookie));
}
