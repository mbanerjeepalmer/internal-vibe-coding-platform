import { saveAppSource } from '../app-source.ts';
import { markSourceSaved } from '../control-plane.ts';
import type { SandboxProvider } from '../opencode/sandbox.ts';

/** Git operations succeed independently of their optional recovery checkpoint. */
export async function checkpointWorkspace(
	db: D1Database,
	bucket: R2Bucket | undefined,
	appId: string,
	provider: SandboxProvider
): Promise<string | null> {
	if (!bucket) return 'Checkpoint skipped because R2 is not configured.';
	try {
		await saveAppSource(bucket, appId, provider);
		await markSourceSaved(db, appId);
		return null;
	} catch {
		return 'The Git operation succeeded, but the R2 recovery checkpoint could not be saved. Download or push the workspace before destroying the sandbox.';
	}
}
