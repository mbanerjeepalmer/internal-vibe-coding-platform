import { getEffectiveAppSkillIds } from './control-plane';
import { SKILL_CATALOG } from './skills';
import { loadAppSource } from './app-source';
import type { SandboxStartOptions } from './opencode/sandbox';

/**
 * Resolves the sandbox start options for an App: Kitchen guidance, the
 * effective skill set (Kitchen defaults with any per-App overrides applied —
 * AGENTS.md wrapper step 5), and, when a saved snapshot exists, a restore
 * callback (see SandboxStartOptions.restoreSnapshot). Every route that can be
 * the first to provision an App's sandbox, or that re-syncs its guidance on a
 * turn, must call this the same way so a fresh sandbox always contains the same
 * thing. `/models` runs before `/session` in the client's own startup sequence
 * (see OpencodeSession.init), so it — not `/session` — is usually the real
 * first-creation race winner.
 */
export async function resolveSandboxStartOptions(
	db: D1Database,
	app: { id: string; kitchenId: string; agentGuidance: string },
	platform: App.Platform | undefined,
	environment?: Record<string, string>
): Promise<SandboxStartOptions> {
	const skillIds = new Set(await getEffectiveAppSkillIds(db, app.kitchenId, app.id));
	const kitchenSkills = SKILL_CATALOG.filter((s) => skillIds.has(s.id)).map((s) => ({ id: s.id, content: s.content }));
	const bucket = platform?.env.APP_SOURCE;
	return {
		kitchenGuidance: app.agentGuidance,
		kitchenSkills,
		environment,
		restoreSnapshot: bucket ? () => loadAppSource(bucket, app.id) : undefined
	};
}
