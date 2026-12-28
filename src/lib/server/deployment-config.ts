import { parse, type ParseError } from 'jsonc-parser';
import { appHostnameForWorker } from './worker-naming.ts';

export type DeploymentStorage = { databaseId: string; databaseName: string };

/**
 * Only application source/build settings cross the deployment boundary. Use an
 * allowlist, not a list of bindings to remove: Wrangler adds new target-owning
 * fields over time. Account, routes, and custom domains are platform authority.
 */
const APPLICATION_CONFIG_FIELDS = new Set([
	'main',
	'find_additional_modules',
	'preserve_file_names',
	'base_dir',
	'compatibility_date',
	'compatibility_flags',
	'assets',
	'rules',
	'no_bundle',
	'build',
	'minify',
	'tsconfig',
	'jsx_factory',
	'jsx_fragment',
	'keep_names',
	'define',
	'alias',
	'text_blobs',
	'data_blobs',
	'wasm_modules',
	'python_modules',
	'limits',
	'placement',
	'observability',
	'upload_source_maps',
	'vars'
]);

/** Build the only Wrangler config used for deploy/undeploy, outside Git source. */
export function buildDeploymentConfig(
	source: string,
	expectedWorkerName: string,
	storage?: DeploymentStorage
) {
	const errors: ParseError[] = [];
	const value = parse(source, errors, {
		allowTrailingComma: true,
		disallowComments: false,
		allowEmptyContent: false
	}) as unknown;
	if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('wrangler.jsonc is invalid or is not a JSON object.');
	}
	const config: Record<string, unknown> = {};
	for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
		if (APPLICATION_CONFIG_FIELDS.has(field)) config[field] = fieldValue;
	}
	config.name = expectedWorkerName;
	config.workers_dev = false;
	config.preview_urls = false;
	config.routes = [{ pattern: appHostnameForWorker(expectedWorkerName), custom_domain: true }];
	if (storage) {
		config.d1_databases = [
			{
				binding: 'DB',
				database_name: storage.databaseName,
				database_id: storage.databaseId,
				migrations_dir: 'migrations'
			}
		];
	}
	return `${JSON.stringify(config, null, 2)}\n`;
}
