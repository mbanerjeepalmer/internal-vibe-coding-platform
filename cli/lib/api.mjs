const RESPONSE_LIMIT = 2 * 1024 * 1024;

export function machineUrl(baseUrl, appId, suffix = '') {
	const base = new URL(baseUrl);
	const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(base.hostname);
	if (
		!['http:', 'https:'].includes(base.protocol) ||
		(base.protocol === 'http:' && !loopback) ||
		base.username ||
		base.password
	) {
		throw new Error('Base URL must use HTTPS, except for explicit loopback development.');
	}
	const path = `/api/machine/v1/apps/${encodeURIComponent(appId)}${suffix}`;
	return new URL(path, base);
}

async function readJson(response) {
	if (!response.body) return null;
	const reader = response.body.getReader();
	const chunks = [];
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		size += value.byteLength;
		if (size > RESPONSE_LIMIT) {
			await reader.cancel();
			throw new Error('Machine API response was too large.');
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const text = new TextDecoder().decode(bytes);
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		return { error: { code: 'INVALID_RESPONSE', message: 'Machine API returned invalid JSON.' } };
	}
}

export async function machineRequest({
	baseUrl,
	appId,
	suffix = '',
	method = 'GET',
	body,
	idempotencyKey,
	token
}) {
	const headers = {
		accept: 'application/json',
		authorization: `Bearer ${token}`
	};
	if (body !== undefined) headers['content-type'] = 'application/json';
	if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
	const response = await fetch(machineUrl(baseUrl, appId, suffix), {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		redirect: 'error'
	});
	return { status: response.status, body: await readJson(response) };
}
