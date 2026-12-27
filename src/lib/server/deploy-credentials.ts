import type { CloudflareCredentials } from './app-storage.ts';
import { effectiveKitchenSecrets } from './secrets.ts';

/** Resolve only the Kitchen-owned pair used by platform deployment operations. */
export async function getDeployCredentials(
	db: D1Database,
	kitchenId: string,
	platform: App.Platform | undefined
): Promise<CloudflareCredentials | null> {
	const keyMaterial = platform?.env?.SECRET_ENCRYPTION_KEY;
	const kitchenSecrets = keyMaterial ? await effectiveKitchenSecrets(db, kitchenId, keyMaterial) : {};
	const token = kitchenSecrets.CLOUDFLARE_API_TOKEN;
	const accountId = kitchenSecrets.CLOUDFLARE_ACCOUNT_ID;
	if (!token || !accountId) return null;
	return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId };
}
