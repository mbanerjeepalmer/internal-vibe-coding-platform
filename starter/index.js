export default {
	async fetch(request, env) {
		if (new URL(request.url).pathname === '/health') {
			return Response.json({ ok: true, database: Boolean(env.DB) });
		}

		return new Response('Hello from Vibe Kitchen!\n', {
			headers: { 'content-type': 'text/plain; charset=utf-8' }
		});
	}
};
