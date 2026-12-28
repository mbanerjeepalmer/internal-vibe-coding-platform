import { serializeGzipTarArchive } from './git/archive.ts';
import type { GitWorkspaceFile } from './git/model.ts';
import { validateWorkerProject, type WorkerContractIssue } from './worker-contract.ts';
import { appUrlForWorker } from './worker-naming.ts';

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const WRANGLER_VERSION = '4.177.0';
const WRANGLER_BIN = '/usr/local/bin/wrangler';
const WORK_DIR = '/workspace';
const OUTPUT_LIMIT = 16 * 1024;
const LOG_LIMIT = 128 * 1024;
const COMMAND_TIMEOUT_MS = 300_000;

export class WorkerContractError extends Error {
	readonly issues: WorkerContractIssue[];

	constructor(issues: WorkerContractIssue[]) {
		super('The project does not satisfy the Vibe Kitchen Worker contract.');
		this.name = 'WorkerContractError';
		this.issues = issues;
	}
}

/** Validate and package an exact Git tree without provisioning any compute. */
export async function prepareWorkerDeployment(files: GitWorkspaceFile[]) {
	const projectFiles: Record<string, Uint8Array> = {};
	for (const file of files) {
		if (projectFiles[file.path]) {
			throw new WorkerContractError([
				{ code: 'DUPLICATE_FILE_PATH', message: `Duplicate repository path: ${file.path}`, field: file.path }
			]);
		}
		projectFiles[file.path] = file.data;
	}
	const configSource = projectFiles['wrangler.jsonc'] ? decoder.decode(projectFiles['wrangler.jsonc']) : '';
	const validation = validateWorkerProject({ configSource, files: projectFiles });
	if (!validation.valid) throw new WorkerContractError(validation.issues);

	const vars = validation.config?.vars;
	const publicVariables = vars && typeof vars === 'object' && !Array.isArray(vars) ? Object.keys(vars) : [];
	return {
		archive: await serializeGzipTarArchive(files),
		configSource,
		hasPackage: Boolean(projectFiles['package.json']),
		hasMigrations: Object.keys(projectFiles).some((path) => path.startsWith('migrations/') && path.endsWith('.sql')),
		publicVariables
	};
}

export type DeploymentCredentials = {
	CLOUDFLARE_API_TOKEN: string;
	CLOUDFLARE_ACCOUNT_ID: string;
};

export type WorkerDeploymentInput = {
	archive: Uint8Array;
	deploymentConfig: string;
	hasPackage: boolean;
	hasMigrations: boolean;
	credentials: DeploymentCredentials;
	secrets: Record<string, string>;
	/** Test-only timeout override. Production uses the fixed default. */
	commandTimeoutMs?: number;
};

export type WorkerDeploymentResult = {
	success: boolean;
	/** True once Wrangler accepted the Worker, even if a later step failed. */
	deployed: boolean;
	log: string;
	url?: string;
};

type ExecOptions = {
	cwd?: string;
	env?: Record<string, string>;
	stdin?: ReadableStream<Uint8Array>;
	stdout?: 'pipe' | 'ignore';
	stderr?: 'pipe' | 'ignore' | 'combined';
	signal?: AbortSignal;
};

type ExecProcess = {
	stdout?: ReadableStream<Uint8Array> | null;
	stderr?: ReadableStream<Uint8Array> | null;
	exitCode: Promise<number>;
	kill?: () => void;
};

export type DeploymentContainer = {
	readonly running: boolean;
	start(options: {
		image: string;
		entrypoint: string[];
		enableInternet: boolean;
		instance: 'standard-1';
	}): void;
	exec(command: string[], options?: ExecOptions): Promise<ExecProcess>;
	destroy(reason?: string): Promise<void>;
};

type CommandResult = { stdout: string; stderr: string; exitCode: number };

function byteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

function textStream(value: string): ReadableStream<Uint8Array> {
	return byteStream(encoder.encode(value));
}

async function readOutput(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string> {
	if (!stream) return '';
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let captured = 0;
	let truncated = false;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		if (captured < OUTPUT_LIMIT) {
			const remaining = OUTPUT_LIMIT - captured;
			const slice = value.subarray(0, remaining);
			chunks.push(slice);
			captured += slice.byteLength;
			if (value.byteLength > slice.byteLength) truncated = true;
		} else if (value.byteLength > 0) {
			truncated = true;
		}
	}
	const output = decoder.decode(concat(chunks));
	return truncated ? `${output}\n[output truncated]` : output;
}

function concat(chunks: Uint8Array[]): Uint8Array {
	const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
	const result = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return result;
}

async function runCommand(
	container: DeploymentContainer,
	command: string[],
	options: ExecOptions & { timeoutMs?: number } = {}
): Promise<CommandResult> {
	const controller = new AbortController();
	const { timeoutMs: _timeoutMs, ...execOptions } = options;
	const process = await container.exec(command, { ...execOptions, signal: controller.signal });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			process.kill?.();
			reject(new Error(`Command timed out: ${command[0]}`));
		}, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
	});
	try {
		const [stdout, stderr, exitCode] = await Promise.race([
			Promise.all([readOutput(process.stdout), readOutput(process.stderr), process.exitCode]),
			timeout
		]);
		return { stdout, stderr, exitCode };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function redact(value: string, input: WorkerDeploymentInput): string {
	const secrets = [
		input.credentials.CLOUDFLARE_API_TOKEN,
		input.credentials.CLOUDFLARE_ACCOUNT_ID,
		...Object.values(input.secrets)
	]
		.filter(Boolean)
		.sort((a, b) => b.length - a.length);
	let result = value;
	for (const secret of secrets) result = result.split(secret).join('[redacted]');
	return result;
}

function configuredAppUrl(deploymentConfig: string): string {
	const config = JSON.parse(deploymentConfig) as unknown;
	if (!config || typeof config !== 'object' || Array.isArray(config)) {
		throw new Error('Platform deployment config is not an object.');
	}
	const workerName = (config as { name?: unknown }).name;
	if (typeof workerName !== 'string') throw new Error('Platform deployment config has no Worker name.');
	return appUrlForWorker(workerName);
}

function secretNames(output: string): Set<string> {
	const parsed = JSON.parse(output) as unknown;
	if (!Array.isArray(parsed)) throw new Error('Wrangler secret list returned an invalid response.');
	const names = new Set<string>();
	for (const entry of parsed) {
		const name = typeof entry === 'string' ? entry : (entry as { name?: unknown })?.name;
		if (typeof name !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
			throw new Error('Wrangler secret list returned an invalid secret name.');
		}
		names.add(name);
	}
	return names;
}

/**
 * Run a validated archive through a fixed, non-shell deployment sequence.
 * App secrets are never placed in process.env; they are streamed only to
 * Wrangler's secret reconciliation command after the Worker has deployed.
 */
export async function runWorkerDeployment(
	container: DeploymentContainer,
	input: WorkerDeploymentInput
): Promise<WorkerDeploymentResult> {
	let log = '';
	let deployed = false;
	let success = false;
	let url: string | undefined;
	const append = (value: string) => {
		log = `${log}${value}`.slice(-LOG_LIMIT);
	};
	const toolEnv = {
		NODE_EXTRA_CA_CERTS: '/etc/cloudflare/certs/cloudflare-containers-ca.crt',
		NPM_CONFIG_CACHE: '/tmp/vibe-npm-cache'
	};
	const deployEnv = { ...toolEnv, ...input.credentials };
	const timeoutMs = input.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
	const run = async (label: string, command: string[], options: ExecOptions = {}) => {
		append(`\n$ ${label}\n`);
		const result = await runCommand(container, command, { ...options, timeoutMs });
		append(result.stdout);
		append(result.stderr);
		if (result.exitCode !== 0) {
			throw new Error(`${label} failed with exit code ${result.exitCode}.`);
		}
		return result;
	};

	try {
		const publicUrl = configuredAppUrl(input.deploymentConfig);
		if (container.running) await container.destroy('Replacing a previous deployment container');
		container.start({
			image: 'cloudflare/debian-trixie',
			entrypoint: ['sleep', 'infinity'],
			enableInternet: true,
			instance: 'standard-1'
		});

		await run('Install pinned Wrangler', [
			'npm',
			'install',
			'--global',
			`wrangler@${WRANGLER_VERSION}`,
			'--no-audit',
			'--no-fund'
		], { env: toolEnv });
		await run('Create workspace', ['mkdir', '-p', WORK_DIR]);
		await run('Extract exact commit', ['tar', '-xzf', '-', '-C', WORK_DIR], {
			stdin: byteStream(input.archive)
		});
		await run('Write platform deployment config', ['tee', `${WORK_DIR}/.wrangler.vibe.jsonc`], {
			stdin: textStream(input.deploymentConfig),
			stdout: 'ignore'
		});
		if (input.hasPackage) {
			await run('Install locked dependencies without scripts', [
				'npm',
				'ci',
				'--ignore-scripts',
				'--no-audit',
				'--no-fund'
			], { cwd: WORK_DIR, env: toolEnv });
		}

		if (input.hasMigrations) {
			await run('Apply App D1 migrations', [
				WRANGLER_BIN,
				'd1',
				'migrations',
				'apply',
				'DB',
				'--remote',
				'--config',
				'.wrangler.vibe.jsonc'
			], { cwd: WORK_DIR, env: deployEnv });
		}
		await run('Deploy exact Worker revision', [
			WRANGLER_BIN,
			'deploy',
			'--config',
			'.wrangler.vibe.jsonc'
		], { cwd: WORK_DIR, env: deployEnv });
		deployed = true;
		url = publicUrl;

		const listed = await run('List deployed runtime secrets', [
			WRANGLER_BIN,
			'secret',
			'list',
			'--format',
			'json',
			'--config',
			'.wrangler.vibe.jsonc'
		], { cwd: WORK_DIR, env: deployEnv });
		const existing = secretNames(listed.stdout);
		const desired = new Set(Object.keys(input.secrets));
		const reconciliation: Record<string, string | null> = { ...input.secrets };
		for (const name of existing) {
			if (!desired.has(name)) reconciliation[name] = null;
		}
		const entries = Object.entries(reconciliation).sort(([a], [b]) => a.localeCompare(b));
		for (let offset = 0; offset < entries.length; offset += 100) {
			const batch = Object.fromEntries(entries.slice(offset, offset + 100));
			await run('Reconcile runtime secrets', [WRANGLER_BIN, 'secret', 'bulk', '--config', '.wrangler.vibe.jsonc'], {
				cwd: WORK_DIR,
				env: deployEnv,
				stdin: textStream(JSON.stringify(batch))
			});
		}
		success = true;
	} catch (error) {
		append(`\n${error instanceof Error ? error.message : String(error)}\n`);
	} finally {
		if (container.running) {
			try {
				await container.destroy('Deployment container cleanup');
			} catch (error) {
				success = false;
				append(`\nContainer cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
			}
		}
	}

	return { success, deployed, log: redact(log, input), ...(url ? { url } : {}) };
}
