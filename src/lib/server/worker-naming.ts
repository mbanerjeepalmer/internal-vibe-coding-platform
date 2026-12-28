const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const APP_ZONE = 'vibe.kitchen';

/** The deterministic Cloudflare Worker script name for an App. */
export function workerNameForApp(projectId: string) {
	return `vibe-${projectId}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

/** The exact public hostname owned by the platform for a Worker. */
export function appHostnameForWorker(workerName: string) {
	if (!DNS_LABEL.test(workerName)) throw new Error('Invalid platform Worker name.');
	return `${workerName}.${APP_ZONE}`;
}

/** The public App URL, derived from platform state rather than Wrangler output. */
export function appUrlForWorker(workerName: string) {
	return `https://${appHostnameForWorker(workerName)}`;
}
