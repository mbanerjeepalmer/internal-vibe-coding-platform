/** Initialise the app-scoped bridge before a turn, failing closed on restore errors.
 * @param {{needsProvisioning(): Promise<boolean>, provision(snapshot: Uint8Array | null): Promise<void>, start(options: {kitchenGuidance?: string, kitchenSkills?: Array<{id: string, content: string}>, environment?: Record<string, string>}): Promise<void>}} workspace
 * @param {{restoreSnapshot?: () => Promise<Uint8Array | null>, kitchenGuidance?: string, kitchenSkills?: Array<{id: string, content: string}>, environment?: Record<string, string>}} options
 */
export async function preparePiWorkspace(workspace, options) {
  if (!workspace || typeof workspace.needsProvisioning !== 'function' || typeof workspace.provision !== 'function' || typeof workspace.start !== 'function') {
    throw new Error('Pi workspace backend is not configured.');
  }
  if (await workspace.needsProvisioning()) {
    const snapshot = options.restoreSnapshot ? await options.restoreSnapshot() : null;
    await workspace.provision(snapshot);
  }
  await workspace.start({ kitchenGuidance: options.kitchenGuidance, kitchenSkills: options.kitchenSkills, environment: options.environment });
}
