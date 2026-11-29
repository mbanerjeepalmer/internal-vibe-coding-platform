/** Run the restore before seeding a new workspace. An unfinished marker is
 * retained on failure so a later retry cannot mistake partial files for a
 * working workspace. `load` returns null only when no snapshot exists. */
export async function restoreIfNeeded(ops: {
	needed: boolean;
	markPending: () => Promise<void>;
	load: () => Promise<Uint8Array | null>;
	restore: (bytes: Uint8Array) => Promise<void>;
	markComplete: () => Promise<void>;
}): Promise<void> {
	if (!ops.needed) return;
	await ops.markPending();
	const snapshot = await ops.load();
	if (snapshot !== null) await ops.restore(snapshot);
	await ops.markComplete();
}

/** Never discard a live workspace when its durable backup failed. */
export async function saveBeforeDestroy(ops: {
	save: () => Promise<void>;
	destroy: () => Promise<void>;
	markDestroyed: () => Promise<void>;
}): Promise<void> {
	await ops.save();
	await ops.destroy();
	await ops.markDestroyed();
}
