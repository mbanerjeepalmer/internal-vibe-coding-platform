import { getEffectiveAppSkillIds } from './control-plane';
import { SKILL_CATALOG } from './skills';
import { loadAppSource } from './app-source';
import type { AuthEnv } from './auth';
import { getAppRepository } from './git/control-plane';
import { restoreGitWorkspace } from './git/restore';
import { gitHubClientForUser } from './git/server';
import type { SandboxStartOptions } from './opencode/sandbox';

export type GitRequestContext = { userId: string; requestOrigin: string };

/**
 * Resolve guidance, skills, and source restoration for an App. Git is the
 * canonical source for linked Apps; R2 is only an uncommitted-work checkpoint
 * and is restored solely when its tagged base commit still matches. Otherwise
 * the exact recorded Git commit is downloaded through the server-side client.
 */
export async function resolveSandboxStartOptions(
	db: D1Database,
	app: { id: string; kitchenId: string; agentGuidance: string; currentRevision?: string | null },
	platform: App.Platform | undefined,
	environment?: Record<string, string>,
	gitContext?: GitRequestContext
): Promise<SandboxStartOptions> {
	const [skillIds, repository] = await Promise.all([
		getEffectiveAppSkillIds(db, app.kitchenId, app.id),
		getAppRepository(db, app.id)
	]);
	const skillIdSet = new Set(skillIds);
	const kitchenSkills = SKILL_CATALOG.filter((skill) => skillIdSet.has(skill.id)).map((skill) => ({
		id: skill.id,
		content: skill.content
	}));
	const bucket = platform?.env.APP_SOURCE;

	let restoreSnapshot: SandboxStartOptions['restoreSnapshot'];
	if (repository) {
		restoreSnapshot = () => restoreGitWorkspace({
			baseCommit: repository.baseCommit,
			checkpointCommit: bucket ? app.currentRevision ?? null : null,
			loadCheckpoint: () => bucket ? loadAppSource(bucket, app.id) : Promise.resolve(null),
			loadCommit: async (commit) => {
				if (!gitContext || !platform) {
					throw new Error('Authenticated Git request context is required to restore this App.');
				}
				const { client } = await gitHubClientForUser(
					db,
					platform.env as AuthEnv,
					gitContext.userId,
					gitContext.requestOrigin
				);
				return client.cloneCommit(repository, commit);
			}
		});
	} else if (bucket) {
		restoreSnapshot = () => loadAppSource(bucket, app.id);
	}

	return {
		sourceMode: repository ? 'git' : 'snapshot',
		kitchenGuidance: app.agentGuidance,
		kitchenSkills,
		environment,
		restoreSnapshot
	};
}
