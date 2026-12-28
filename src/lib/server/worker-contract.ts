import { parse, type ParseError } from 'jsonc-parser';

export type WorkerProjectFile = string | Uint8Array;

export type WorkerProjectInput = {
	configSource: string;
	files: Record<string, WorkerProjectFile>;
};

export type WorkerContractIssue = {
	code: string;
	message: string;
	field?: string;
};

export type WorkerContractResult = {
	valid: boolean;
	issues: WorkerContractIssue[];
	config: Record<string, unknown> | null;
};

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
const PLATFORM_CREDENTIAL_NAMES = new Set(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);
const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENTRYPOINT = /\.(?:[cm]?js|[cm]?ts)$/;
const MIGRATION_NAME = /^\d+_[A-Za-z0-9][A-Za-z0-9_-]*\.sql$/;
const decoder = new TextDecoder();

const SUPPORTED_FIELDS = new Set([
	'$schema',
	'name',
	'main',
	'compatibility_date',
	'compatibility_flags',
	'assets',
	'd1_databases',
	'vars',
	'minify',
	'observability'
]);

const PLATFORM_OWNED_FIELDS = new Set([
	'account_id',
	'routes',
	'route',
	'workers_dev',
	'preview_urls',
	'triggers',
	'r2_buckets',
	'kv_namespaces',
	'durable_objects',
	'queues',
	'workflows',
	'services',
	'ai',
	'vectorize',
	'hyperdrive',
	'secrets_store_secrets',
	'dispatch_namespaces',
	'access',
	'env'
]);

const ASSET_FIELDS = new Set([
	'directory',
	'binding',
	'html_handling',
	'not_found_handling',
	'run_worker_first'
]);

const D1_FIELDS = new Set(['binding', 'database_name', 'database_id', 'migrations_dir']);
const PACKAGE_SCRIPTS = new Set(['dev', 'test', 'check', 'typecheck']);

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Normalise a repository-relative path, rejecting traversal and absolute paths. */
function relativePath(value: unknown): string | null {
	if (
		typeof value !== 'string' ||
		!value ||
		value.includes('\0') ||
		value.includes('\\') ||
		value.includes(':') ||
		value.startsWith('/')
	) {
		return null;
	}
	const parts: string[] = [];
	for (const part of value.split('/')) {
		if (!part || part === '.') continue;
		if (part === '..') return null;
		parts.push(part);
	}
	return parts.length ? parts.join('/') : null;
}

function fileText(file: WorkerProjectFile): string {
	return typeof file === 'string' ? file : decoder.decode(file);
}

function validDate(value: unknown): value is string {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00.000Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Validate the portable Worker project contract without deploying anything.
 * Deployment integration is intentionally separate; this function is pure and
 * returns every issue it finds so an agent can correct its project in one pass.
 */
export function validateWorkerProject(input: WorkerProjectInput): WorkerContractResult {
	const issues: WorkerContractIssue[] = [];
	const add = (code: string, message: string, field?: string) => {
		issues.push({ code, message, ...(field ? { field } : {}) });
	};

	const files = new Map<string, WorkerProjectFile>();
	for (const [candidate, contents] of Object.entries(input.files)) {
		const path = relativePath(candidate);
		if (!path) {
			add('INVALID_FILE_PATH', `Invalid repository path: ${candidate}`);
			continue;
		}
		if (files.has(path)) {
			add('DUPLICATE_FILE_PATH', `Duplicate repository path after normalisation: ${path}`, path);
			continue;
		}
		files.set(path, contents);

		const parts = path.split('/');
		const name = parts.at(-1) ?? '';
		if (
			parts.some(
				(part) =>
					part === '.env' ||
					part.startsWith('.env.') ||
					part === '.envrc' ||
					part === '.dev.vars' ||
					part.startsWith('.dev.vars.') ||
					part === '.wrangler.vibe.jsonc'
			)
		) {
			add('SENSITIVE_FILE', 'Environment files and generated deployment config are not allowed in a Worker project.', path);
		}
		if (parts.some((part) => part === '.git' || part === '.wrangler' || part === 'node_modules')) {
			add('GENERATED_FILE', 'VCS metadata, Wrangler state, and dependencies must not be committed.', path);
		}
		if (name === 'wrangler.toml' || name === 'wrangler.json') {
			add('UNSUPPORTED_CONFIG_FILE', 'Use only wrangler.jsonc for portable Worker configuration.', path);
		}
		if (path.startsWith('migrations/') && path.endsWith('.sql') && !MIGRATION_NAME.test(name)) {
			add(
				'INVALID_MIGRATION_NAME',
				'D1 migrations must be named like migrations/0001_description.sql.',
				path
			);
		}
	}

	if (!files.has('wrangler.jsonc')) {
		add('CONFIG_FILE_REQUIRED', 'The project must contain wrangler.jsonc.', 'wrangler.jsonc');
	}

	const errors: ParseError[] = [];
	const parsed = parse(input.configSource, errors, {
		allowTrailingComma: true,
		disallowComments: false,
		allowEmptyContent: false
	}) as unknown;
	if (errors.length || !isRecord(parsed)) {
		add('INVALID_CONFIG', 'wrangler.jsonc must be a valid JSONC object.');
		return { valid: false, issues, config: null };
	}
	const config = parsed;

	for (const field of Object.keys(config)) {
		if (field === 'build') {
			add('CUSTOM_BUILD_NOT_SUPPORTED', 'Custom Wrangler build commands are not supported.', field);
		} else if (PLATFORM_OWNED_FIELDS.has(field)) {
			add('PLATFORM_OWNED_FIELD', `${field} is owned by Vibe Kitchen or is not a supported App capability.`, field);
		} else if (!SUPPORTED_FIELDS.has(field)) {
			add('UNSUPPORTED_FIELD', `${field} is not supported by the Vibe Kitchen Worker contract.`, field);
		}
	}

	if (config.$schema !== undefined && typeof config.$schema !== 'string') {
		add('INVALID_FIELD', '$schema must be a string.', '$schema');
	}
	if (config.name !== undefined && (typeof config.name !== 'string' || !WORKER_NAME.test(config.name))) {
		add('INVALID_FIELD', 'name must be a valid local Worker name; Vibe Kitchen replaces it at deploy time.', 'name');
	}

	const main = relativePath(config.main);
	if (!main || !ENTRYPOINT.test(main)) {
		add('INVALID_ENTRYPOINT', 'main must be a repository-relative JavaScript or TypeScript entrypoint.', 'main');
	} else if (!files.has(main)) {
		add('ENTRYPOINT_NOT_FOUND', `Worker entrypoint ${main} does not exist.`, 'main');
	}
	if (!validDate(config.compatibility_date)) {
		add('INVALID_COMPATIBILITY_DATE', 'compatibility_date must be a real date in YYYY-MM-DD form.', 'compatibility_date');
	}
	if (
		config.compatibility_flags !== undefined &&
		(!Array.isArray(config.compatibility_flags) ||
			config.compatibility_flags.some((flag) => typeof flag !== 'string' || !/^[a-z0-9_]+$/.test(flag)))
	) {
		add('INVALID_FIELD', 'compatibility_flags must be an array of Workers compatibility flag names.', 'compatibility_flags');
	}

	if (config.assets !== undefined) {
		if (!isRecord(config.assets)) {
			add('INVALID_FIELD', 'assets must be an object.', 'assets');
		} else {
			for (const field of Object.keys(config.assets)) {
				if (!ASSET_FIELDS.has(field)) add('UNSUPPORTED_ASSET_FIELD', `${field} is not supported for assets.`, `assets.${field}`);
			}
			const directory = relativePath(config.assets.directory);
			if (!directory) {
				add('INVALID_ASSET_DIRECTORY', 'assets.directory must be a safe repository-relative path.', 'assets.directory');
			} else if (![...files.keys()].some((path) => path.startsWith(`${directory}/`))) {
				add('ASSET_DIRECTORY_NOT_FOUND', `Assets directory ${directory} does not contain any project files.`, 'assets.directory');
			}
			if (config.assets.binding !== 'ASSETS') {
				add('ASSETS_BINDING_REQUIRED', 'assets.binding must be ASSETS so Worker code can use env.ASSETS.', 'assets.binding');
			}
			if (
				config.assets.html_handling !== undefined &&
				!['auto-trailing-slash', 'force-trailing-slash', 'drop-trailing-slash', 'none'].includes(String(config.assets.html_handling))
			) {
				add('INVALID_FIELD', 'assets.html_handling is not a supported Wrangler value.', 'assets.html_handling');
			}
			if (
				config.assets.not_found_handling !== undefined &&
				!['single-page-application', '404-page', 'none'].includes(String(config.assets.not_found_handling))
			) {
				add('INVALID_FIELD', 'assets.not_found_handling is not a supported Wrangler value.', 'assets.not_found_handling');
			}
			if (
				config.assets.run_worker_first !== undefined &&
				typeof config.assets.run_worker_first !== 'boolean' &&
				(!Array.isArray(config.assets.run_worker_first) ||
					config.assets.run_worker_first.some((rule) => typeof rule !== 'string'))
			) {
				add('INVALID_FIELD', 'assets.run_worker_first must be a boolean or an array of route rules.', 'assets.run_worker_first');
			}
		}
	}

	if (config.d1_databases !== undefined) {
		if (!Array.isArray(config.d1_databases) || config.d1_databases.length > 1) {
			add('INVALID_D1_CONFIG', 'At most one local D1 declaration is allowed, using the DB binding.', 'd1_databases');
		} else if (config.d1_databases.length === 1) {
			const database = config.d1_databases[0] as unknown;
			if (!isRecord(database)) {
				add('INVALID_D1_CONFIG', 'The local D1 declaration must be an object.', 'd1_databases');
			} else {
				for (const field of Object.keys(database)) {
					if (!D1_FIELDS.has(field)) add('UNSUPPORTED_D1_FIELD', `${field} is not allowed in the portable D1 declaration.`, `d1_databases.${field}`);
				}
				if (database.binding !== 'DB') add('INVALID_D1_BINDING', 'The only supported D1 binding is DB.', 'd1_databases.binding');
				if (relativePath(database.migrations_dir) !== 'migrations') {
					add('INVALID_MIGRATIONS_DIRECTORY', 'd1_databases.migrations_dir must be migrations.', 'd1_databases.migrations_dir');
				}
				for (const field of ['database_name', 'database_id'] as const) {
					if (database[field] !== undefined && (typeof database[field] !== 'string' || !database[field])) {
						add('INVALID_FIELD', `${field} must be a non-empty local placeholder string.`, `d1_databases.${field}`);
					}
				}
			}
		}
	}

	if (config.vars !== undefined) {
		if (!isRecord(config.vars)) {
			add('INVALID_FIELD', 'vars must be an object containing non-secret public values.', 'vars');
		} else {
			for (const [name, value] of Object.entries(config.vars)) {
				if (PLATFORM_CREDENTIAL_NAMES.has(name)) {
					add('RESERVED_VAR_NAME', `${name} is reserved for platform deployment credentials.`, `vars.${name}`);
				}
				if (!ENV_NAME.test(name)) add('INVALID_VAR_NAME', `Public variable ${name} must be an uppercase environment-variable name.`, `vars.${name}`);
				if (!['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) {
					add('INVALID_VAR_VALUE', `Public variable ${name} must be a string, finite number, or boolean; use secret controls for credentials.`, `vars.${name}`);
				}
			}
		}
	}
	if (config.minify !== undefined && typeof config.minify !== 'boolean') {
		add('INVALID_FIELD', 'minify must be a boolean.', 'minify');
	}
	if (config.observability !== undefined) {
		if (!isRecord(config.observability)) {
			add('INVALID_FIELD', 'observability must be an object.', 'observability');
		} else {
			for (const field of Object.keys(config.observability)) {
				if (!['enabled', 'head_sampling_rate'].includes(field)) {
					add('UNSUPPORTED_FIELD', `${field} is not supported in observability.`, `observability.${field}`);
				}
			}
			if (config.observability.enabled !== undefined && typeof config.observability.enabled !== 'boolean') {
				add('INVALID_FIELD', 'observability.enabled must be a boolean.', 'observability.enabled');
			}
			const rate = config.observability.head_sampling_rate;
			if (rate !== undefined && (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1)) {
				add('INVALID_FIELD', 'observability.head_sampling_rate must be between 0 and 1.', 'observability.head_sampling_rate');
			}
		}
	}

	const packageFile = files.get('package.json');
	if (packageFile !== undefined) {
		if (!files.has('package-lock.json')) {
			add('LOCKFILE_REQUIRED', 'package.json requires a committed package-lock.json.', 'package.json');
		}
		try {
			const packageJson = JSON.parse(fileText(packageFile)) as unknown;
			if (!isRecord(packageJson)) throw new Error('not an object');
			if (packageJson.scripts !== undefined) {
				if (!isRecord(packageJson.scripts)) {
					add('INVALID_FIELD', 'package.json scripts must be an object.', 'package.json.scripts');
				} else {
					for (const script of Object.keys(packageJson.scripts)) {
						if (!PACKAGE_SCRIPTS.has(script)) {
							add('UNSUPPORTED_PACKAGE_SCRIPT', `Package script ${script} is not supported; only dev, test, check, and typecheck are allowed.`, `package.json.scripts.${script}`);
						}
					}
				}
			}
		} catch {
			add('INVALID_PACKAGE', 'package.json must contain valid JSON.', 'package.json');
		}
	}

	return { valid: issues.length === 0, issues, config };
}
