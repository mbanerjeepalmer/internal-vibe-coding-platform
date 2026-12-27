import { gzipSync } from 'node:zlib';

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export function bytes(value) {
  return typeof value === 'string' ? encoder.encode(value) : value;
}

function writeOctal(header, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0') + '\0';
  header.write(text, offset, length, 'ascii');
}

export function tarEntry({ path, data = '', mode = 0o644, type = '0', linkname = '' }) {
  const content = bytes(data);
  const header = Buffer.alloc(512);
  header.write(path, 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, content.byteLength);
  writeOctal(header, 136, 12, 0);
  header.fill(32, 148, 156);
  header.write(type, 156, 1, 'ascii');
  header.write(linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const padding = Buffer.alloc((512 - (content.byteLength % 512)) % 512);
  return Buffer.concat([header, content, padding]);
}

export function paxEntry(path) {
  const record = ` path=${path}\n`;
  let length = Buffer.byteLength(record) + 1;
  while (Buffer.byteLength(`${length}${record}`) !== length) {
    length = Buffer.byteLength(`${length}${record}`);
  }
  return tarEntry({ path: 'pax-header', data: `${length}${record}`, type: 'x' });
}

export function tarArchive(entries) {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

export function gzipArchive(entries) {
  return new Uint8Array(gzipSync(tarArchive(entries)));
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}
