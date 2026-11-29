/**
 * Pi Durable tool registration for a server-authorised App's sandbox.
 *
 * `projectId` comes from requireAppAccess, never from a model tool argument.
 * The provider must address that same App and must already exist; in
 * particular, executing a tool must not create an unexpected empty workspace.
 * This is not an authorization boundary on its own: register this tool only in
 * an App-scoped agent after the request has been authorised.
 * @param {{ projectId: string, provider: { executeShellCommand(id: string, command: string): Promise<{exitCode: number, output: string}> }, schema: any }} options
 */
export function createSandboxCommandTool({ projectId, provider, schema }) {
  if (!projectId || typeof projectId !== 'string') throw new TypeError('App id is required');
  if (!provider || typeof provider.executeShellCommand !== 'function') throw new TypeError('Sandbox command provider is required');
  return {
    name: 'run_command',
    description: 'Run a shell command in the current app workspace. Command output may be truncated.',
    parameters: schema,
    // A process may have completed an external side effect just before a
    // crash. Pi must not automatically replay it on recovery.
    replay: /** @type {const} */ ('unsafe'),
    async execute(/** @type {{command: string}} */ { command }) {
      if (typeof command !== 'string' || !command.trim() || command.length > 16000) {
        throw new Error('Command must be between 1 and 16000 characters.');
      }
      const result = await provider.executeShellCommand(projectId, command);
      const output = typeof result.output === 'string' ? result.output : '';
      const limit = 16000;
      const truncated = output.length > limit;
      const text = `${truncated ? '[Earlier output omitted]\n' : ''}${output.slice(-limit)}\nExit code: ${result.exitCode}`;
      return { output: [{ type: /** @type {const} */ ('text'), text }] };
    }
  };
}
