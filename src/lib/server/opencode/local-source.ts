import { parseGzipTarArchive } from '../git/archive.ts';

/**
 * Replace a local workspace while preserving the working-directory inode.
 * Validation happens before any rename. A failed swap attempts a complete
 * rollback and preserves the backup directory if rollback itself fails.
 */
export async function replaceLocalSourceFromArchive(cwd: string, archive: Uint8Array) {
	await parseGzipTarArchive(archive);
	const fs = await import('node:fs/promises');
	const os = await import('node:os');
	const path = await import('node:path');
	const { execFile } = await import('node:child_process');
	const { promisify } = await import('node:util');
	const run = promisify(execFile);
	const id = crypto.randomUUID();
	const archivePath = path.join(os.tmpdir(), `vibe-replace-${id}.tar.gz`);
	const staging = path.join(os.tmpdir(), `vibe-staging-${id}`);
	const backup = path.join(os.tmpdir(), `vibe-backup-${id}`);
	await Promise.all([
		fs.mkdir(staging, { recursive: true }),
		fs.mkdir(backup, { recursive: true }),
		fs.writeFile(archivePath, archive)
	]);
	const movedOld: string[] = [];
	const movedNew: string[] = [];
	let preserveBackup = false;
	try {
		await run('tar', ['-xzf', archivePath, '-C', staging]);
		try {
			for (const name of await fs.readdir(cwd)) {
				await fs.rename(path.join(cwd, name), path.join(backup, name));
				movedOld.push(name);
			}
			for (const name of await fs.readdir(staging)) {
				await fs.rename(path.join(staging, name), path.join(cwd, name));
				movedNew.push(name);
			}
		} catch (error) {
			try {
				for (const name of movedNew.reverse()) {
					await fs.rm(path.join(cwd, name), { recursive: true, force: true });
				}
				for (const name of movedOld.reverse()) {
					await fs.rename(path.join(backup, name), path.join(cwd, name));
				}
			} catch (rollbackError) {
				preserveBackup = true;
				throw new AggregateError([error, rollbackError], 'Workspace replacement and rollback both failed; backup preserved.');
			}
			throw error;
		}
	} finally {
		await Promise.all([
			fs.rm(archivePath, { force: true }),
			fs.rm(staging, { recursive: true, force: true }),
			preserveBackup ? Promise.resolve() : fs.rm(backup, { recursive: true, force: true })
		]);
	}
}
