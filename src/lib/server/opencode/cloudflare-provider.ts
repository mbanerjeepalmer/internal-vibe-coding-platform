import type { FileEntry, PreviewTarget, Sandbox, SandboxProvider, SandboxStartOptions } from './sandbox.ts';
import { cloudflareProject } from './cloudflare-project.ts';
import { parseGzipTarArchive } from '../git/archive.ts';

/**
 * Operations provided by an app-scoped Durable Object. Provisioning must be
 * atomic within the object: `provision` must never replace an existing project.
 * The caller is responsible for authorizing the app before constructing a
 * provider or invoking any of its methods.
 */
export interface CloudflareWorkspaceBridge {
	proxy(port: number, request: Request): Promise<Response>;
	isRunning(): Promise<boolean>;
	needsProvisioning(): Promise<boolean>;
	provision(snapshot: Uint8Array | null): Promise<void>;
	start(options: {
		sourceMode?: 'snapshot' | 'git';
		kitchenGuidance?: string;
		kitchenSkills?: SandboxStartOptions['kitchenSkills'];
		environment?: Record<string, string>;
	}): Promise<void>;
	destroy(): Promise<void>;
	execute(command: string): Promise<{ exitCode: number; output: string }>;
	listFiles(path: string): Promise<FileEntry[]>;
	writeFile(path: string, content: Uint8Array): Promise<void>;
	exportSource(): Promise<Uint8Array>;
	replaceSourceFromArchive?(archive: Uint8Array): Promise<void>;
}

export interface CloudflareWorkspaceNamespace {
	getByName(name: string): CloudflareWorkspaceBridge;
}

function cleanPath(input: string, allowEmpty: boolean): string {
	if (typeof input !== 'string' || input.includes('\0') || input.startsWith('/') || input.startsWith('\\') || /^[a-z]:/i.test(input))
		throw new Error('Invalid path.');
	const parts = input.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.');
	if (parts.includes('..') || (!allowEmpty && parts.length === 0)) throw new Error('Invalid path.');
	return parts.join('/');
}

/** Request-scoped adapter. Requires a Cloudflare workspace binding/implementation. */
export class CloudflareWorkspaceProvider implements SandboxProvider {
	private readonly namespace: CloudflareWorkspaceNamespace;
	private readonly pending = new Map<string, Promise<void>>();
	constructor(namespace: CloudflareWorkspaceNamespace) {
		this.namespace = namespace;
	}

	private project(id: string) {
		return cloudflareProject(this.namespace, id);
	}
	private bridge(id: string) {
		// Reuse the canonical UUID validation used by the port bridge.
		this.project(id);
		return this.namespace.getByName(`app:${id.toLowerCase()}`);
	}

	async getOrCreateSandbox(id: string, options: SandboxStartOptions = {}): Promise<Sandbox> {
		const bridge = this.bridge(id);
		const key = id.toLowerCase();
		let pending = this.pending.get(key);
		if (!pending) {
			pending = (async () => {
				if (await bridge.needsProvisioning()) {
					// Never turn an R2 read failure into an empty workspace.
					const snapshot = options.restoreSnapshot ? await options.restoreSnapshot() : null;
					await bridge.provision(snapshot);
				}
				await bridge.start({
					sourceMode: options.sourceMode,
					kitchenGuidance: options.kitchenGuidance,
					kitchenSkills: options.kitchenSkills,
					environment: options.environment
				});
			})();
			this.pending.set(key, pending);
			void pending
				.finally(() => {
					if (this.pending.get(key) === pending) this.pending.delete(key);
				})
				.catch(() => {});
		}
		await pending;
		return this.project(id).agent();
	}
	async isSandboxAwake(id: string): Promise<boolean> {
		return this.bridge(id).isRunning();
	}
	async getPreviewUrl(id: string, port: number): Promise<PreviewTarget> {
		return this.project(id).preview(port);
	}
	async destroySandbox(id: string): Promise<void> {
		return this.bridge(id).destroy();
	}
	async executeShellCommand(id: string, command: string) {
		return this.bridge(id).execute(command);
	}
	async executeProjectCommand(id: string, command: string) {
		return this.bridge(id).execute(command);
	}
	async listFiles(id: string, path: string, options?: SandboxStartOptions): Promise<FileEntry[]> {
		const safe = cleanPath(path, true);
		await this.getOrCreateSandbox(id, options);
		return this.bridge(id).listFiles(safe);
	}
	async writeFile(id: string, path: string, content: Uint8Array, options?: SandboxStartOptions): Promise<void> {
		const safe = cleanPath(path, false);
		await this.getOrCreateSandbox(id, options);
		await this.bridge(id).writeFile(safe, content);
	}
	async exportSource(id: string): Promise<Uint8Array> {
		return this.bridge(id).exportSource();
	}
	async replaceSourceFromArchive(id: string, archive: Uint8Array, options: SandboxStartOptions = {}) {
		const bridge = this.bridge(id);
		if (!bridge.replaceSourceFromArchive) {
			throw new Error('This Cloudflare workspace bridge does not support Git workspace replacement yet.');
		}
		await parseGzipTarArchive(archive);
		await this.getOrCreateSandbox(id, options);
		await bridge.replaceSourceFromArchive(archive);
	}
	async deployProject() {
		return {
			success: false,
			log: 'Deployment is not available through the Cloudflare sandbox provider yet. Configure SANDBOX_PROVIDER=daytona for deploy/undeploy, or use the platform deploy flow after Cloudflare deploy support lands.'
		};
	}
	async undeployProject() {
		return {
			success: false,
			log: 'Undeployment is not available through the Cloudflare sandbox provider yet. Configure SANDBOX_PROVIDER=daytona for deploy/undeploy, or use the platform deploy flow after Cloudflare deploy support lands.'
		};
	}
}
