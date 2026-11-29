/**
 * Transport to an App-scoped durable Pi backend. The app id is selected by
 * the authorisation layer and is never supplied in the request body. A
 * missing binding is an explicit failure: there is no insecure local fallback.
 *
 * The backend must implement submit(prompt, operationId) idempotently and
 * return an immediately usable JSON result. This transport is intentionally
 * independent of OpenCode's session IDs and event schema.
 * @param {{ namespace?: {getByName(name: string): {submit(prompt: string, operationId: string, appId: string): Promise<any>}}, appId: string, prompt: string, operationId: string }} options
 */
export async function submitPiTurn({ namespace, appId, prompt, operationId }) {
  if (!namespace || typeof namespace.getByName !== 'function') throw new Error('Pi Durable backend is not configured.');
  if (typeof appId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId)) {
    throw new Error('Invalid app id.');
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000) throw new TypeError('Prompt must be between 1 and 16000 characters.');
  if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) throw new TypeError('Invalid operation id.');
  const stub = namespace.getByName(appId.toLowerCase());
  if (!stub || typeof stub.submit !== 'function') throw new Error('Pi Durable backend is unavailable.');
  return stub.submit(prompt, operationId, appId.toLowerCase());
}
