import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';

// This API only exists for the explicitly configured, app-scoped Pi backend.
// Never fall back to an unrelated OpenCode conversation.
type PiNamespace = { getByName(name: string): {
  messages(appId: string): Promise<unknown>;
  abort(operationId: string, appId: string): Promise<boolean>;
} };

export const GET: RequestHandler = async (event) => {
  const { app } = await requireAppAccess(event);
  const namespace = (event.platform?.env as unknown as { PI_HARNESS?: PiNamespace } | undefined)?.PI_HARNESS;
  if (!namespace) return json({ error: 'Pi Durable backend is not configured.' }, { status: 503 });
  const appId = app.id.toLowerCase();
  try {
    return json({ messages: await namespace.getByName(appId).messages(appId) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return json({ error: 'Pi Durable conversation is unavailable.' }, { status: 502 });
  }
};

export const DELETE: RequestHandler = async (event) => {
  const { app } = await requireAppAccess(event);
  const namespace = (event.platform?.env as unknown as { PI_HARNESS?: PiNamespace } | undefined)?.PI_HARNESS;
  if (!namespace) return json({ error: 'Pi Durable backend is not configured.' }, { status: 503 });
  const operationId = event.url.searchParams.get('operationId') ?? '';
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) return json({ error: 'A valid operationId is required.' }, { status: 400 });
  const appId = app.id.toLowerCase();
  try {
    return json({ aborted: await namespace.getByName(appId).abort(operationId, appId) });
  } catch {
    return json({ error: 'Pi Durable could not stop the operation.' }, { status: 502 });
  }
};
