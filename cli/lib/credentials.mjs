import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const SERVICE = 'io.vibe.kitchen.machine';
const APP_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const TOKEN_PATTERN = /^vk_machine_[A-Za-z0-9_-]{43}$/;
const NOT_FOUND = /could not be found|not found|no such/i;

export function validateAppId(appId) {
	if (!APP_PATTERN.test(appId ?? '')) throw new Error('A valid App id is required.');
	return appId;
}

export function validateToken(token) {
	if (!TOKEN_PATTERN.test(token ?? '')) throw new Error('A valid Vibe Kitchen machine token is required.');
	return token;
}

function exitResult(child) {
	return new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code) => resolve(code ?? 1));
	});
}

async function keychainSet(appId, token) {
	// Interactive security reads the command on stdin. The token therefore
	// never appears in argv, shell history, or this CLI's output.
	const child = spawn('/usr/bin/security', ['-i'], {
		stdio: ['pipe', 'ignore', 'ignore']
	});
	child.stdin.on('error', () => {});
	const result = exitResult(child);
	child.stdin.end(
		`add-generic-password -s "${SERVICE}" -a "${appId}" -w "${token}" -U\n`
	);
	if (await result !== 0) throw new Error('macOS Keychain rejected the credential.');
}

async function keychainGet(appId) {
	const child = spawn('/usr/bin/security', [
		'find-generic-password',
		'-s',
		SERVICE,
		'-a',
		appId,
		'-w'
	], { stdio: ['ignore', 'pipe', 'pipe'] });
	let output = '';
	let errors = '';
	child.stdout.setEncoding('utf8');
	child.stderr.setEncoding('utf8');
	child.stdout.on('data', (chunk) => {
		output = (output + chunk).slice(-16_384);
	});
	child.stderr.on('data', (chunk) => {
		errors = (errors + chunk).slice(-4096);
	});
	const result = exitResult(child);
	if (await result !== 0) {
		if (NOT_FOUND.test(errors)) throw new Error('No machine token is stored for this App.');
		throw new Error('macOS Keychain could not read the credential.');
	}
	return validateToken(output.trim());
}

async function keychainClear(appId) {
	const child = spawn('/usr/bin/security', [
		'delete-generic-password',
		'-s',
		SERVICE,
		'-a',
		appId
	], { stdio: ['ignore', 'ignore', 'pipe'] });
	let errors = '';
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (chunk) => {
		errors = (errors + chunk).slice(-4096);
	});
	if (await exitResult(child) !== 0 && !NOT_FOUND.test(errors)) {
		throw new Error('macOS Keychain could not remove the credential.');
	}
}

function credentialPath(appId) {
	const root = process.env.VK_CONFIG_DIR ?? join(homedir(), '.config', 'vibe-kitchen');
	return join(root, 'credentials', `${appId}.token`);
}

function ownedByCurrentUser(stat) {
	return typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

async function fileSet(appId, token) {
	const path = credentialPath(appId);
	const directory = dirname(path);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const directoryStat = await lstat(directory);
	if (!directoryStat.isDirectory() || !ownedByCurrentUser(directoryStat)) {
		throw new Error('Credential directory has an unsafe owner or file type.');
	}
	await chmod(directory, 0o700);
	const temporary = join(directory, `.${appId}.${randomUUID()}.tmp`);
	try {
		// Exclusive creation applies 0600 before content is written; rename
		// atomically replaces the destination without following a symlink.
		await writeFile(temporary, `${token}\n`, { mode: 0o600, flag: 'wx' });
		await rename(temporary, path);
	} finally {
		await unlink(temporary).catch(() => {});
	}
}

async function fileGet(appId) {
	let handle;
	try {
		handle = await open(
			credentialPath(appId),
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
			0o600
		);
		const stat = await handle.stat();
		if (!stat.isFile() || !ownedByCurrentUser(stat) || (stat.mode & 0o077) !== 0) {
			throw new Error('Credential file has unsafe permissions, owner, or file type.');
		}
		return validateToken((await handle.readFile('utf8')).trim());
	} catch (error) {
		if (error?.code === 'ENOENT') throw new Error('No machine token is stored for this App.');
		throw error;
	} finally {
		await handle?.close();
	}
}

async function fileClear(appId) {
	try {
		await unlink(credentialPath(appId));
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error;
	}
}

const useFiles = process.env.VK_CREDENTIAL_STORE === 'file' || process.platform !== 'darwin';
export const credentialStoreName = useFiles ? 'the 0600 credential file' : 'macOS Keychain';

export const credentials = useFiles
	? { set: fileSet, get: fileGet, clear: fileClear }
	: { set: keychainSet, get: keychainGet, clear: keychainClear };
