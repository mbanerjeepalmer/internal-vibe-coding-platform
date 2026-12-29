/** Origins allowed for Better Auth browser and OIDC server-to-server requests. */
export async function trustedAuthOrigins(db: D1Database, requestOrigin: string): Promise<string[]> {
	const origins = new Set([requestOrigin]);
	try {
		const config = await db
			.prepare('SELECT callback_url AS callbackUrl FROM platform_oidc_config WHERE id = 1')
			.first<{ callbackUrl: string }>();
		if (config?.callbackUrl) origins.add(new URL(config.callbackUrl).origin);
	} catch {
		// Setup may not have run yet. Keep the request origin rather than
		// weakening CSRF checks or trusting every caller-supplied origin.
	}
	return [...origins];
}
