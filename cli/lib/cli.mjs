import { randomUUID } from 'node:crypto';
import { credentials, credentialStoreName, validateAppId, validateToken } from './credentials.mjs';
import { machineRequest } from './api.mjs';

const HELP = `Vibe Kitchen machine deployment CLI

Usage:
  vk auth set --app <appId>             Read a token from stdin and store it
  vk auth clear --app <appId>           Remove the stored token
  vk deployments --app <appId>          List recent deployment attempts
  vk deploy --app <appId> --commit <sha> [--idempotency-key <key>]
  vk status --app <appId> --deployment <id>
  vk rollback --app <appId> --deployment <id> [--idempotency-key <key>]
  vk recover --app <appId> --deployment <id> --confirm inspect-worker

Options:
  --base-url <url>       Default: VK_BASE_URL or https://vibe.kitchen
  --idempotency-key <key>  Reuse a key to retry without duplicate deployment

Tokens are never accepted as command-line arguments. auth set reads stdin.
Interactive terminal input is disabled to prevent terminal echo.
Rollback redeploys a Worker SHA; it does not roll back D1 data or secrets.
`;

const VALUE_OPTIONS = new Set(['app', 'commit', 'deployment', 'idempotency-key', 'base-url', 'confirm']);
const COMMANDS = new Set(['auth', 'deployments', 'deploy', 'status', 'rollback', 'recover']);

function parse(argv) {
	for (const argument of argv) {
		if (argument.includes('vk_machine_')) {
			throw new Error('Credential material is not allowed in command arguments.');
		}
	}
	const [command, ...rest] = argv;
	if (command && command !== 'help' && !COMMANDS.has(command)) {
		throw new Error('Unknown command. Run vk help.');
	}
	const flags = {};
	const positional = [];
	for (let index = 0; index < rest.length; index += 1) {
		const argument = rest[index];
		if (!argument.startsWith('--')) {
			positional.push(argument);
			continue;
		}
		const equal = argument.indexOf('=');
		const key = argument.slice(2, equal === -1 ? undefined : equal);
		if (key === 'help') {
			flags.help = true;
			continue;
		}
		if (!VALUE_OPTIONS.has(key)) throw new Error('Unknown option.');
		let value = equal === -1 ? undefined : argument.slice(equal + 1);
		if (value === undefined) {
			const next = rest[index + 1];
			if (next && !next.startsWith('--')) {
				value = next;
				index += 1;
			}
		}
		if (!value) throw new Error(`Option --${key} requires a nonempty value.`);
		flags[key] = value;
	}
	return { command, flags, positional };
}

function assertOptions(command, flags, allowed) {
	for (const key of Object.keys(flags)) {
		if (key !== 'help' && !allowed.includes(key)) {
			throw new Error(`Option --${key} is not allowed for ${command}.`);
		}
	}
}

function required(flags, name) {
	const value = flags[name];
	if (typeof value !== 'string' || !value) throw new Error(`--${name} is required.`);
	return value;
}

function optional(flags, name) {
	return flags[name];
}

function baseUrl(flags) {
	return optional(flags, 'base-url') ?? process.env.VK_BASE_URL ?? 'https://vibe.kitchen';
}

async function readTokenStdin() {
	if (process.stdin.isTTY) {
		throw new Error('Interactive token entry is disabled. Pipe the token from a credential vault on stdin.');
	}
	let value = '';
	for await (const chunk of process.stdin) {
		value += chunk.toString();
		if (value.length > 16_384) throw new Error('Token input was too large.');
	}
	return validateToken(value.trim());
}

function print(body) {
	process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
}

async function request(flags, options) {
	const appId = validateAppId(required(flags, 'app'));
	const token = await credentials.get(appId);
	return machineRequest({
		baseUrl: baseUrl(flags),
		appId,
		token,
		...options
	});
}

export async function main(argv) {
	const { command, flags, positional } = parse(argv);
	if (!command || command === 'help' || flags.help) {
		process.stdout.write(HELP);
		return 0;
	}
	if (command === 'auth') {
		assertOptions(command, flags, ['app']);
		const [action, ...extra] = positional;
		if (extra.length) throw new Error('Unexpected positional argument.');
		const appId = validateAppId(required(flags, 'app'));
		if (action === 'set') {
			const token = await readTokenStdin();
			await credentials.set(appId, token);
			process.stderr.write(`Stored the machine token in ${credentialStoreName}.\n`);
			return 0;
		}
		if (action === 'clear') {
			await credentials.clear(appId);
			process.stderr.write('Removed the stored machine token.\n');
			return 0;
		}
		throw new Error('Use auth set or auth clear.');
	}
	if (positional.length) throw new Error('Unexpected positional argument.');

	if (command === 'deployments') {
		assertOptions(command, flags, ['app', 'base-url']);
		const result = await request(flags, { suffix: '/deployments?limit=20' });
		print(result.body);
		return result.status >= 400 ? 1 : 0;
	}
	if (command === 'deploy') {
		assertOptions(command, flags, ['app', 'commit', 'idempotency-key', 'base-url']);
		const commit = required(flags, 'commit');
		if (!/^[0-9a-f]{40}$/i.test(commit)) throw new Error('--commit must be a full 40-character Git SHA.');
		const result = await request(flags, {
			suffix: '/deployments',
			method: 'POST',
			body: { commit },
			idempotencyKey: optional(flags, 'idempotency-key') ?? randomUUID()
		});
		print(result.body);
		return result.status >= 400 ? 1 : 0;
	}
	if (command === 'status') {
		assertOptions(command, flags, ['app', 'deployment', 'base-url']);
		const deployment = required(flags, 'deployment');
		const result = await request(flags, {
			suffix: `/deployments/${encodeURIComponent(deployment)}`
		});
		print(result.body);
		return result.status >= 400 ? 1 : 0;
	}
	if (command === 'rollback') {
		assertOptions(command, flags, ['app', 'deployment', 'idempotency-key', 'base-url']);
		const deployment = required(flags, 'deployment');
		const result = await request(flags, {
			suffix: `/deployments/${encodeURIComponent(deployment)}/rollback`,
			method: 'POST',
			idempotencyKey: optional(flags, 'idempotency-key') ?? randomUUID()
		});
		print(result.body);
		return result.status >= 400 ? 1 : 0;
	}
	if (command === 'recover') {
		assertOptions(command, flags, ['app', 'deployment', 'confirm', 'base-url']);
		const deployment = required(flags, 'deployment');
		const confirm = required(flags, 'confirm');
		const result = await request(flags, {
			suffix: `/deployments/${encodeURIComponent(deployment)}/recover`,
			method: 'POST',
			body: { confirm }
		});
		print(result.body);
		return result.status >= 400 ? 1 : 0;
	}
	throw new Error('Unknown command. Run vk help.');
}
