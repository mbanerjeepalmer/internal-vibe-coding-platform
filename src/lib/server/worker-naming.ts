/** The deterministic Cloudflare Worker script name for an App. */
export function workerNameForApp(projectId: string) {
	return `vibe-${projectId}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}
