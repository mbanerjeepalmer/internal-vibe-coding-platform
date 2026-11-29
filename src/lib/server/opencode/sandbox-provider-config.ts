export type SandboxProviderKind = 'daytona' | 'local' | 'cloudflare';

export function resolveSandboxProviderKind(input: {
	requested?: string | undefined;
	hasDaytonaApiKey: boolean;
	hasCloudflareBinding: boolean;
	dev: boolean;
}): SandboxProviderKind {
	const requested = (input.requested ?? '').trim().toLowerCase();
	if (requested === 'daytona' || requested === 'local' || requested === 'cloudflare') return requested;
	if (requested) {
		throw new Error(
			`SANDBOX_PROVIDER must be "daytona", "cloudflare", or "local" (got "${requested}"). ` +
				'Set it explicitly to avoid ambiguous sandbox provisioning.'
		);
	}
	// Back-compat for existing local/dev setups; production must be explicit.
	if (input.hasDaytonaApiKey) return 'daytona';
	if (input.dev) return 'local';
	throw new Error(
		'SANDBOX_PROVIDER is not configured. Set SANDBOX_PROVIDER=daytona or cloudflare in production; ' +
			'local sandboxes are only allowed in explicit dev/local configuration.'
	);
}

export function assertSandboxProviderConfig(
	kind: SandboxProviderKind,
	input: { hasDaytonaApiKey: boolean; hasCloudflareBinding: boolean; dev: boolean }
) {
	if (kind === 'daytona' && !input.hasDaytonaApiKey) {
		throw new Error('SANDBOX_PROVIDER=daytona requires DAYTONA_API_KEY to be configured.');
	}
	if (kind === 'cloudflare' && !input.hasCloudflareBinding) {
		throw new Error(
			'SANDBOX_PROVIDER=cloudflare requires the Cloudflare workspace binding to be configured. ' +
				'This is not yet provisioned in production; use SANDBOX_PROVIDER=daytona until Cloudflare sandbox infrastructure is verified.'
		);
	}
	if (kind === 'local' && !input.dev) {
		throw new Error('SANDBOX_PROVIDER=local is not allowed in production. Configure a remote sandbox provider.');
	}
}
