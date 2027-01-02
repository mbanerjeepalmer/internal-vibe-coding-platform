const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const APP_ZONE = 'vibe.kitchen';

/** The deterministic Cloudflare Worker script name for an App. */
export function workerNameForApp(projectId: string, subdomain?: string | null) {
	if (subdomain) {
		const normalized = subdomain.trim().toLowerCase();
		if (!DNS_LABEL.test(normalized)) throw new Error('Invalid App subdomain.');
		return normalized;
	}
	return `vibe-${projectId}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

export function normalizeAppSubdomain(value: string) {
	const normalized = value.trim().toLowerCase();
	if (!DNS_LABEL.test(normalized) || normalized.length > 63) {
		throw new Error('Use 1–63 lowercase letters, numbers, or hyphens; do not start or end with a hyphen.');
	}
	if (normalized === 'www' || normalized === 'vibe') throw new Error('That subdomain is reserved.');
	return normalized;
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
