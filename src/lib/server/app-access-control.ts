import type { KitchenRole } from './control-plane.ts';

/** Resolve App access for Kitchen members, organisation owners, and Executive Chefs. */
export async function getAppAccess(db: D1Database, userId: string, appId: string) {
	const app = await db
		.prepare(
			`SELECT a.id, a.name, a.kitchen_id AS kitchenId, k.name AS kitchenName, a.git_branch AS gitBranch,
			 a.current_revision AS currentRevision,
			 a.sandbox_id AS sandboxId, a.sandbox_state AS sandboxState, a.sandbox_enabled AS sandboxEnabled,
			 a.opencode_session_id AS opencodeSessionId, a.source_saved_at AS sourceSavedAt,
			 a.cf_worker_id AS cfWorkerId, a.subdomain AS subdomain,
			 k.agent_guidance AS agentGuidance,
			 k.default_model_id AS defaultModelId, k.default_model_provider_id AS defaultModelProviderId,
			 CASE WHEN om.role = 'owner' OR pa.user_id IS NOT NULL THEN 'head_chef' ELSE km.role END AS role
			 FROM apps a JOIN kitchens k ON k.id = a.kitchen_id
			 LEFT JOIN platform_admins pa ON pa.user_id = ?
			 LEFT JOIN kitchen_memberships km ON km.kitchen_id = k.id AND km.user_id = ?
			 LEFT JOIN organisation_memberships om ON om.organisation_id = k.organisation_id AND om.user_id = ?
			 WHERE a.id = ? AND (km.user_id IS NOT NULL OR om.role = 'owner' OR pa.user_id IS NOT NULL)`
		)
		.bind(userId, userId, userId, appId)
		.first<{
			id: string;
			name: string;
			kitchenId: string;
			kitchenName: string;
			gitBranch: string;
			currentRevision: string | null;
			sandboxId: string | null;
			sandboxState: string;
			sandboxEnabled: number;
			opencodeSessionId: string | null;
			sourceSavedAt: string | null;
			cfWorkerId: string | null;
			subdomain: string | null;
			agentGuidance: string;
			defaultModelId: string | null;
			defaultModelProviderId: string | null;
			role: KitchenRole;
		}>();
	return app ? { ...app, sandboxEnabled: app.sandboxEnabled === 1 } : null;
}
