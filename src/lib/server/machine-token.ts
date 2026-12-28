export const MACHINE_TOKEN_PREFIX = 'vk_machine_';
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^vk_machine_[A-Za-z0-9_-]{43}$/;

function base64Url(bytes: Uint8Array) {
	let binary = '';
	for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function isMachineTokenFormat(token: string) {
	return TOKEN_PATTERN.test(token);
}

/** Parse only the dedicated machine credential scheme; browser cookies are irrelevant. */
export function bearerMachineToken(authorization: string | null): string | null {
	if (!authorization) return null;
	const match = /^Bearer ([^\s]+)$/.exec(authorization.trim());
	const token = match?.[1] ?? '';
	return isMachineTokenFormat(token) ? token : null;
}

export async function hashMachineToken(token: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
}

/** Generate 256 bits of randomness. Only the hash is suitable for storage. */
export async function generateMachineToken() {
	const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
	const token = `${MACHINE_TOKEN_PREFIX}${base64Url(bytes)}`;
	return { token, tokenHash: await hashMachineToken(token) };
}
