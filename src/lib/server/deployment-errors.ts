export class DeploymentError extends Error {
	readonly status: number;
	readonly code: string;
	readonly deploymentId?: string;

	constructor(message: string, status: number, code: string, deploymentId?: string) {
		super(message);
		this.status = status;
		this.code = code;
		this.deploymentId = deploymentId;
	}
}
