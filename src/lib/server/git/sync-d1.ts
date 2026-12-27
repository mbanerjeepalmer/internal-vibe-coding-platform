import { getAppRepository, markRepositorySynced } from './control-plane.ts';
import type { GitSyncStore } from './sync.ts';
import { checkpointWorkspace } from './checkpoint.ts';

/** Adapt D1/R2 resources to the pure sync service's store boundary. */
export function d1SyncStore(db: D1Database, appId: string, bucket: R2Bucket | undefined): GitSyncStore {
	return {
		getRepository: () => getAppRepository(db, appId),
		markSynced: (expectedBase, newHead) => markRepositorySynced(db, appId, expectedBase, newHead),
		checkpoint: (provider) => checkpointWorkspace(db, bucket, appId, provider)
	};
}
