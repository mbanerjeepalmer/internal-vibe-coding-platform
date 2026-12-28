import type { RequestHandler } from './$types';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { requireSandboxAccess } from '$lib/server/authz';
import { resolveSandboxStartOptions } from '$lib/server/sandbox-context';

// Proxies an arbitrary port inside a project's sandbox (e.g. a dev server the
// agent started) same-origin, the same way the opencode SSE stream is proxied.
// Known limitation (matches the open question in docs/03_opencode_backend_spec.md):
// this doesn't rewrite HTML/asset URLs, so a dev server that emits root-absolute
// asset paths (most do by default) will 404 through this prefix unless it's
// configured with a matching base path. Good enough for a same-page app or a
// dev server already configured for a base path; a real reverse-proxy rewriter
// is future work.
const proxy: RequestHandler = async (event) => {
	const { url, request, fetch, params } = event;
	const port = Number(params.port);
	if (!Number.isInteger(port) || port <= 0) {
		return new Response('invalid port', { status: 400 });
	}

	const { db, user, app } = await requireSandboxAccess(event);
	const provider = getSandboxProvider(event.platform);
	const options = await resolveSandboxStartOptions(db, app, event.platform, undefined, {
		userId: user.id,
		requestOrigin: event.url.origin
	});
	await provider.getOrCreateSandbox(app.id, options);
	const target = await provider.getPreviewUrl(app.id, port);
	const upstreamUrl = new URL(`${target.url}/${params.path ?? ''}${url.search}`);

	const proxied = new Request(upstreamUrl, {
		method: request.method,
		headers: { ...target.headers },
		body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
		redirect: 'manual'
	});
	const upstream = target.fetch ? await target.fetch(proxied) : await fetch(proxied);

	return new Response(upstream.body, {
		status: upstream.status,
		headers: upstream.headers
	});
};

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const DELETE = proxy;
export const PATCH = proxy;
