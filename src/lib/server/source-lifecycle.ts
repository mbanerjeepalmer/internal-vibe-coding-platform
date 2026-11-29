/** Run the restore before seeding a new workspace. An unfinished marker is
 * retained on failure so a later retry cannot mistake partial files for a
 * working workspace. `load` returns null only when no snapshot exists. */
export async function restoreIfNeeded(ops: {
	needed: boolean;
	markPending: () => Promise<void>;
	load: () => Promise<Uint8Array | null>;
	restore: (bytes: Uint8Array) => Promise<void>;
	markComplete: () => Promise<void>;
}): Promise<void> {
	if (!ops.needed) return;
	await ops.markPending();
	const snapshot = await ops.load();
	if (snapshot !== null) await ops.restore(snapshot);
	await ops.markComplete();
}

/** Never discard a live workspace when its durable backup failed. */
export async function saveBeforeDestroy(ops: {
	save: () => Promise<void>;
	destroy: () => Promise<void>;
	markDestroyed: () => Promise<void>;
}): Promise<void> {
	await ops.save();
	await ops.destroy();
	await ops.markDestroyed();
}

/** Validate an untrusted tar.gz before passing it to tar in a sandbox. Only
 * plain files and directories are supported; links and extended headers are
 * rejected rather than interpreted differently by different tar versions. */
export async function validateSourceArchive(bytes: Uint8Array): Promise<void> {
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'));
	const reader = stream.getReader();
	const decode = new TextDecoder('utf-8', { fatal: true });
	let pending = new Uint8Array(0);
	let skip = 0;
	let total = 0;
	let zeros = 0;
	let finished = false;
	const names = new Set<string>();
	const field = (header: Uint8Array, start: number, length: number) => {
		const part = header.subarray(start, start + length);
		const nul = part.indexOf(0);
		return decode.decode(nul < 0 ? part : part.subarray(0, nul));
	};
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > 64 * 1024 * 1024) throw new Error('Source archive exceeds the 64 MiB extraction limit');
			const joined = new Uint8Array(pending.length + value.length);
			joined.set(pending); joined.set(value, pending.length); pending = joined;
			while (pending.length) {
				if (skip) {
					const count = Math.min(skip, pending.length);
					pending = pending.slice(count); skip -= count; continue;
				}
				if (pending.length < 512) break;
				const header = pending.subarray(0, 512); pending = pending.slice(512);
				if (header.every((byte) => byte === 0)) { zeros++; if (zeros >= 2) finished = true; continue; }
				if (finished || zeros) throw new Error('Invalid trailing archive data');
				const checksumField = field(header, 148, 8).trim();
				if (!/^[0-7]+$/.test(checksumField)) throw new Error('Invalid archive checksum');
				let sum = 0;
				for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
				if (sum !== parseInt(checksumField, 8)) throw new Error('Invalid archive checksum');
				const raw = field(header, 0, 100);
				const prefix = field(header, 345, 155);
				const name = prefix ? `${prefix}/${raw}` : raw;
				const parts = name.split('/').filter((part) => part !== '' && part !== '.');
				if (!name || name.startsWith('/') || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name) || parts.includes('..')) {
					throw new Error('Unsafe archive path');
				}
				const type = header[156];
				if (type !== 0 && type !== 48 && type !== 53) throw new Error('Archive contains unsupported links or extensions');
				const key = parts.join('/');
				if (names.has(key)) throw new Error('Archive contains duplicate paths');
				names.add(key);
				const sizeField = field(header, 124, 12).trim();
				if (sizeField && !/^[0-7]+$/.test(sizeField)) throw new Error('Invalid archive entry size');
				const size = sizeField ? parseInt(sizeField, 8) : 0;
				if (!Number.isSafeInteger(size) || size > 64 * 1024 * 1024 || (type === 53 && size !== 0)) throw new Error('Invalid archive entry size');
				skip = Math.ceil(size / 512) * 512;
			}
		}
		if (skip || pending.length || !finished) throw new Error('Truncated source archive');
	} finally {
		await reader.cancel().catch(() => {});
	}
}
