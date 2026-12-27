import { DurableObject } from 'cloudflare:workers';
import {
	runWorkerDeployment,
	type DeploymentContainer,
	type WorkerDeploymentInput,
	type WorkerDeploymentResult
} from './worker-deployment.ts';

/**
 * One isolated build container per App. Calls are serialized so two exact-SHA
 * deployments cannot overwrite each other's Worker or runtime secret state.
 * No source, credentials, or runtime secret values are written to DO storage.
 */
export class WorkerBuildRunner extends DurableObject {
	private queue: Promise<void> = Promise.resolve();

	async deploy(input: WorkerDeploymentInput): Promise<WorkerDeploymentResult> {
		const result = this.queue.then(() => this.perform(input));
		this.queue = result.then(
			() => undefined,
			() => undefined
		);
		return result;
	}

	private async perform(input: WorkerDeploymentInput): Promise<WorkerDeploymentResult> {
		const container = this.ctx.container;
		if (!container) {
			return {
				success: false,
				deployed: false,
				log: 'No container is configured for the Worker build runner.'
			};
		}
		const adapter: DeploymentContainer = {
			get running() {
				return container.running;
			},
			start: (options) => container.start(options),
			exec: (command, options) => container.exec(command, options),
			destroy: (reason) => container.destroy(reason)
		};
		return runWorkerDeployment(adapter, input);
	}
}
