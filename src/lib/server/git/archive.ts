import {
	GitSourceError,
	isSensitiveSourcePath,
	validateGitPath,
	type GitWorkspaceFile
} from './model.ts';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export const DEFAULT_ARCHIVE_LIMITS = {
	compressedBytes: 16 * 1024 * 1024,
	uncompressedBytes: 48 * 1024 * 1024,
	fileBytes: 8 * 1024 * 1024,
	totalFileBytes: 32 * 1024 * 1024,
	files: 10_000
} as const;

export async function readLimitedStream(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	label = 'Response'
): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				total += value.byteLength;
				if (total > maxBytes) {
					throw new GitSourceError(`${label} exceeds the ${maxBytes}-byte limit.`, 'ARCHIVE_TOO_LARGE', 413);
				}
				chunks.push(value);
			}
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
	const result = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return result;
}

export async function readLimitedResponse(response: Response, maxBytes: number, label = 'Response') {
	const declared = Number(response.headers.get('content-length') ?? 0);
	if (declared > maxBytes) {
		throw new GitSourceError(`${label} exceeds the ${maxBytes}-byte limit.`, 'ARCHIVE_TOO_LARGE', 413);
	}
	if (!response.body) {
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.byteLength > maxBytes) {
			throw new GitSourceError(`${label} exceeds the ${maxBytes}-byte limit.`, 'ARCHIVE_TOO_LARGE', 413);
		}
		return bytes;
	}
	return readLimitedStream(response.body, maxBytes, label);
}

export async function gunzipArchive(
	input: Uint8Array,
	limits: { compressedBytes?: number; uncompressedBytes?: number } = {}
) {
	const compressedBytes = limits.compressedBytes ?? DEFAULT_ARCHIVE_LIMITS.compressedBytes;
	const uncompressedBytes = limits.uncompressedBytes ?? DEFAULT_ARCHIVE_LIMITS.uncompressedBytes;
	if (input.byteLength > compressedBytes) {
		throw new GitSourceError('Compressed Git archive is too large.', 'ARCHIVE_TOO_LARGE', 413);
	}
	try {
		const copy = Uint8Array.from(input);
		const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
		return await readLimitedStream(stream, uncompressedBytes, 'Git archive');
	} catch (error) {
		if (error instanceof GitSourceError) throw error;
		throw new GitSourceError('Invalid gzip-compressed Git archive.', 'INVALID_ARCHIVE');
	}
}

type TarOptions = {
	/** Remove this many leading path components (GitHub archives need one). */
	stripComponents?: number;
	maxFiles?: number;
	maxFileBytes?: number;
	maxTotalFileBytes?: number;
	allowSensitiveFiles?: boolean;
};

type PaxHeader = { path?: string; size?: number };

function isZeroBlock(bytes: Uint8Array, offset: number) {
	for (let index = 0; index < 512; index += 1) {
		if (bytes[offset + index] !== 0) return false;
	}
	return true;
}

function field(bytes: Uint8Array, offset: number, length: number) {
	return bytes.subarray(offset, offset + length);
}

function stringField(bytes: Uint8Array, offset: number, length: number) {
	const value = field(bytes, offset, length);
	const end = value.indexOf(0);
	return decoder.decode(end === -1 ? value : value.subarray(0, end)).trim();
}

function octalField(bytes: Uint8Array, offset: number, length: number, label: string) {
	const raw = stringField(bytes, offset, length).trim();
	if (!raw) return 0;
	if (!/^[0-7]+$/.test(raw)) {
		throw new GitSourceError(`Invalid tar ${label}; base-256/large headers are not supported.`, 'INVALID_ARCHIVE');
	}
	const value = Number.parseInt(raw, 8);
	if (!Number.isSafeInteger(value)) {
		throw new GitSourceError(`Invalid tar ${label}.`, 'INVALID_ARCHIVE');
	}
	return value;
}

function validateChecksum(header: Uint8Array) {
	const expected = octalField(header, 148, 8, 'checksum');
	let actual = 0;
	for (let index = 0; index < 512; index += 1) {
		actual += index >= 148 && index < 156 ? 32 : header[index];
	}
	if (actual !== expected) {
		throw new GitSourceError('Tar header checksum does not match.', 'INVALID_ARCHIVE');
	}
}

function parsePax(data: Uint8Array): Record<string, string> {
	const records: Record<string, string> = {};
	let offset = 0;
	while (offset < data.byteLength) {
		const space = data.indexOf(32, offset);
		if (space === -1) throw new GitSourceError('Invalid PAX header.', 'INVALID_ARCHIVE');
		const lengthText = decoder.decode(data.subarray(offset, space));
		if (!/^[0-9]+$/.test(lengthText)) throw new GitSourceError('Invalid PAX record length.', 'INVALID_ARCHIVE');
		const length = Number(lengthText);
		const end = offset + length;
		if (length <= space - offset + 1 || end > data.byteLength || data[end - 1] !== 10) {
			throw new GitSourceError('Invalid PAX record boundary.', 'INVALID_ARCHIVE');
		}
		const record = decoder.decode(data.subarray(space + 1, end - 1));
		const equals = record.indexOf('=');
		if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1);
		offset = end;
	}
	return records;
}

function paxHeader(records: Record<string, string>): PaxHeader {
	const size = records.size === undefined ? undefined : Number(records.size);
	if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) {
		throw new GitSourceError('Invalid PAX file size.', 'INVALID_ARCHIVE');
	}
	return { path: records.path, size };
}

/** Parse regular files from a ustar/PAX archive without extracting links or devices. */
export function parseTarArchive(input: Uint8Array, options: TarOptions = {}): GitWorkspaceFile[] {
	const stripComponents = options.stripComponents ?? 0;
	const maxFiles = options.maxFiles ?? DEFAULT_ARCHIVE_LIMITS.files;
	const maxFileBytes = options.maxFileBytes ?? DEFAULT_ARCHIVE_LIMITS.fileBytes;
	const maxTotalFileBytes = options.maxTotalFileBytes ?? DEFAULT_ARCHIVE_LIMITS.totalFileBytes;
	const files: GitWorkspaceFile[] = [];
	const paths = new Set<string>();
	let offset = 0;
	let totalFileBytes = 0;
	let nextPath: string | undefined;
	let nextPax: PaxHeader = {};

	while (offset + 512 <= input.byteLength) {
		if (isZeroBlock(input, offset)) break;
		const header = input.subarray(offset, offset + 512);
		validateChecksum(header);
		offset += 512;

		const headerSize = octalField(header, 124, 12, 'file size');
		const type = String.fromCharCode(header[156] || 48);
		const dataEnd = offset + (nextPax.size ?? headerSize);
		if (dataEnd > input.byteLength) throw new GitSourceError('Truncated tar entry.', 'INVALID_ARCHIVE');
		const data = input.subarray(offset, dataEnd);
		offset = dataEnd + ((512 - (data.byteLength % 512)) % 512);
		if (offset > input.byteLength) throw new GitSourceError('Truncated tar padding.', 'INVALID_ARCHIVE');

		if (type === 'x' || type === 'g') {
			const records = parsePax(data);
			if (type === 'g' && ('path' in records || 'linkpath' in records || 'size' in records)) {
				throw new GitSourceError('Unsafe global PAX header.', 'INVALID_ARCHIVE');
			}
			if (type === 'x') nextPax = paxHeader(records);
			continue;
		}
		if (type === 'L') {
			nextPath = decoder.decode(data).replace(/\0.*$/s, '');
			continue;
		}
		if (type === 'K' || type === '1' || type === '2') {
			throw new GitSourceError('Links in Git archives are not supported yet.', 'UNSUPPORTED_FILE');
		}
		if (type === '3' || type === '4' || type === '6') {
			throw new GitSourceError('Device and FIFO entries are not allowed in Git archives.', 'UNSUPPORTED_FILE');
		}

		const prefix = stringField(header, 345, 155);
		const headerPath = stringField(header, 0, 100);
		const rawPath = nextPath ?? nextPax.path ?? (prefix ? `${prefix}/${headerPath}` : headerPath);
		nextPath = undefined;
		nextPax = {};
		if (type === '5') continue;
		if (type !== '0' && type !== '\0' && type !== '7') {
			throw new GitSourceError(`Unsupported tar entry type ${JSON.stringify(type)}.`, 'UNSUPPORTED_FILE');
		}

		let path: string;
		try {
			path = validateGitPath(rawPath);
		} catch (error) {
			if (error instanceof GitSourceError && error.code === 'INVALID_ARCHIVE') throw error;
			throw error;
		}
		const parts = path.split('/');
		if (parts.length <= stripComponents) {
			throw new GitSourceError('Archive entry has no path after stripping its root directory.', 'INVALID_ARCHIVE');
		}
		path = parts.slice(stripComponents).join('/');
		path = validateGitPath(path);
		if (!options.allowSensitiveFiles && isSensitiveSourcePath(path)) {
			throw new GitSourceError(`Sensitive environment file in repository: ${path}`, 'UNSUPPORTED_FILE');
		}
		if (paths.has(path)) throw new GitSourceError(`Duplicate archive path: ${path}`, 'INVALID_ARCHIVE');
		if (data.byteLength > maxFileBytes) {
			throw new GitSourceError(`File exceeds the archive limit: ${path}`, 'ARCHIVE_TOO_LARGE', 413);
		}
		totalFileBytes += data.byteLength;
		if (totalFileBytes > maxTotalFileBytes || files.length >= maxFiles) {
			throw new GitSourceError('Git archive contains too much source data.', 'ARCHIVE_TOO_LARGE', 413);
		}
		const mode = octalField(header, 100, 8, 'mode');
		paths.add(path);
		files.push({
			path,
			data: new Uint8Array(data),
			mode: mode & 0o111 ? '100755' : '100644'
		});
	}
	return files;
}

export async function parseGzipTarArchive(input: Uint8Array, options: TarOptions = {}) {
	const uncompressed = await gunzipArchive(input);
	return parseTarArchive(uncompressed, options);
}

export async function gitBlobSha(data: Uint8Array) {
	const header = encoder.encode(`blob ${data.byteLength}\0`);
	const bytes = new Uint8Array(header.byteLength + data.byteLength);
	bytes.set(header);
	bytes.set(data, header.byteLength);
	const digest = await crypto.subtle.digest('SHA-1', bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function concatBytes(parts: Uint8Array[]) {
	const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.byteLength;
	}
	return result;
}

function writeTarString(header: Uint8Array, offset: number, length: number, value: string) {
	const encoded = encoder.encode(value);
	if (encoded.byteLength > length) throw new GitSourceError('Tar header field is too long.', 'INVALID_ARCHIVE');
	header.set(encoded, offset);
}

function writeTarOctal(header: Uint8Array, offset: number, length: number, value: number) {
	const octal = value.toString(8);
	if (octal.length > length - 1) throw new GitSourceError('Tar numeric field is too large.', 'INVALID_ARCHIVE');
	writeTarString(header, offset, length, `${octal.padStart(length - 1, '0')}\0`);
}

function tarHeader(name: string, size: number, mode: number, type: string) {
	const header = new Uint8Array(512);
	writeTarString(header, 0, 100, name);
	writeTarOctal(header, 100, 8, mode);
	writeTarOctal(header, 108, 8, 0);
	writeTarOctal(header, 116, 8, 0);
	writeTarOctal(header, 124, 12, size);
	writeTarOctal(header, 136, 12, 0);
	header.fill(32, 148, 156);
	writeTarString(header, 156, 1, type);
	writeTarString(header, 257, 6, 'ustar\0');
	writeTarString(header, 263, 2, '00');
	let checksum = 0;
	for (const byte of header) checksum += byte;
	writeTarString(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
	return header;
}

function paddedTarEntry(header: Uint8Array, data: Uint8Array) {
	return concatBytes([header, data, new Uint8Array((512 - (data.byteLength % 512)) % 512)]);
}

function paxPathRecord(path: string) {
	let length = encoder.encode(` path=${path}\n`).byteLength + 1;
	while (true) {
		const record = `${length} path=${path}\n`;
		const actual = encoder.encode(record).byteLength;
		if (actual === length) return encoder.encode(record);
		length = actual;
	}
}

/** Serialise validated workspace files as a portable PAX tar archive. */
export function serializeTarArchive(files: GitWorkspaceFile[]) {
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	let totalFileBytes = 0;
	const paths = new Set<string>();
	const append = (chunk: Uint8Array) => {
		totalBytes += chunk.byteLength;
		if (totalBytes > DEFAULT_ARCHIVE_LIMITS.uncompressedBytes) {
			throw new GitSourceError('Workspace is too large to serialise safely.', 'ARCHIVE_TOO_LARGE', 413);
		}
		chunks.push(chunk);
	};
	for (const file of files) {
		const path = validateGitPath(file.path);
		if (isSensitiveSourcePath(path)) {
			throw new GitSourceError(`Refusing to serialise sensitive environment file: ${path}`, 'UNSUPPORTED_FILE');
		}
		if (paths.has(path)) throw new GitSourceError(`Duplicate workspace path: ${path}`, 'INVALID_ARCHIVE');
		paths.add(path);
		if (file.data.byteLength > DEFAULT_ARCHIVE_LIMITS.fileBytes) {
			throw new GitSourceError(`File exceeds the archive limit: ${path}`, 'ARCHIVE_TOO_LARGE', 413);
		}
		totalFileBytes += file.data.byteLength;
		if (totalFileBytes > DEFAULT_ARCHIVE_LIMITS.totalFileBytes || paths.size > DEFAULT_ARCHIVE_LIMITS.files) {
			throw new GitSourceError('Workspace contains too much source data.', 'ARCHIVE_TOO_LARGE', 413);
		}
		const pax = paxPathRecord(path);
		append(paddedTarEntry(tarHeader('pax', pax.byteLength, 0o644, 'x'), pax));
		append(paddedTarEntry(
			tarHeader('file', file.data.byteLength, file.mode === '100755' ? 0o755 : 0o644, '0'),
			file.data
		));
	}
	append(new Uint8Array(1024));
	return concatBytes(chunks);
}

export async function gzipTarArchive(input: Uint8Array) {
	const copy = Uint8Array.from(input);
	try {
		const stream = new Blob([copy.buffer]).stream().pipeThrough(new CompressionStream('gzip'));
		return await readLimitedStream(stream, DEFAULT_ARCHIVE_LIMITS.compressedBytes, 'Compressed workspace');
	} catch (error) {
		if (error instanceof GitSourceError) throw error;
		throw new GitSourceError('Could not compress workspace archive.', 'INVALID_ARCHIVE');
	}
}

export async function serializeGzipTarArchive(files: GitWorkspaceFile[]) {
	return gzipTarArchive(serializeTarArchive(files));
}
