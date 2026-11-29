import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';
import { submitPiTurn } from '$lib/server/pi/turn.js';
import { effectiveAppSecrets } from '$lib/server/secrets';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';
import { preparePiWorkspace } from '$lib/server/pi/workspace.js';

/** Experimental Pi transport. It is unavailable until PI_HARNESS is configured. */
export const POST: RequestHandler = async (event) => {
  const { app, db } = await requireAppAccess(event);
  const namespace = (event.platform?.env as unknown as { PI_HARNESS?: { getByName(name: string): { submit(prompt: string, operationId: string, appId: string): Promise<unknown> } } } | undefined)?.PI_HARNESS;
  if (!namespace) return json({ error: 'Pi Durable backend is not configured.' }, { status: 503 });
  let body: unknown;
  try {
    // Bound input before parsing, including requests without Content-Length.
    const reader = event.request.body?.getReader();
    if (!reader) throw new Error('Missing body');
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 65536) {
        await reader.cancel();
        return json({ error: 'Request is too large.' }, { status: 413 });
      }
      chunks.push(value);
    }
    const buffer = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.length; }
    body = JSON.parse(new TextDecoder().decode(buffer));
  }
  catch { return json({ error: 'Expected a JSON request.' }, { status: 400 }); }
  if (!body || typeof body !== 'object' || !('prompt' in body) || !('operationId' in body) || typeof body.prompt !== 'string' || typeof body.operationId !== 'string' || !body.prompt.trim() || body.prompt.length > 16000 || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.operationId)) {
    return json({ error: 'A prompt and operationId are required.' }, { status: 400 });
  }
  try {
    // A Pi tool must never accidentally create an empty workspace: initialise
    // the server-authorised App and restore its source before submitting.
    // The bridge's provision operation must itself serialize concurrent calls.
    const sandbox = event.platform?.env.PI_SANDBOX?.getByName(`app:${app.id.toLowerCase()}`);
    if (!sandbox || !('needsProvisioning' in sandbox) || !('provision' in sandbox) || !('start' in sandbox)) {
      return json({ error: 'Pi workspace backend is not configured.' }, { status: 503 });
    }
    const workspace = sandbox as typeof sandbox & {
      needsProvisioning(): Promise<boolean>;
      provision(snapshot: Uint8Array | null): Promise<void>;
      start(options: { kitchenGuidance?: string; kitchenSkills?: Array<{id: string; content: string}>; environment?: Record<string, string> }): Promise<void>;
    };
    const secrets = await effectiveAppSecrets(db, app.id, event.platform?.env.SECRET_ENCRYPTION_KEY);
    const options = await resolveSandboxStartOptions(db, app, event.platform, secrets);
    await preparePiWorkspace(workspace, options);
    return json(await submitPiTurn({ namespace, appId: app.id, prompt: body.prompt, operationId: body.operationId }));
  } catch {
    // Backend errors may include sensitive model or tool output. Do not send
    // internal exception messages to the browser.
    return json({ error: 'Pi Durable could not complete the request.' }, { status: 502 });
  }
};
