#!/usr/bin/env node
/** Package *already built* modules and optional assets; never runs repo code.
 * Usage: node scripts/package-prototype-artifact.mjs MODULE_DIR ENTRYPOINT OUTPUT.json [ASSET_DIR]
 */
import { readdir, open, lstat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateWorkerArtifact } from '../src/lib/server/trusted-worker-upload.ts';
import { prepareStaticAssets } from '../src/lib/server/trusted-worker-assets.ts';

const MIME = {html:'text/html', css:'text/css', js:'application/javascript', mjs:'application/javascript', json:'application/json', svg:'image/svg+xml', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', ico:'image/x-icon', woff:'font/woff', woff2:'font/woff2', txt:'text/plain', wasm:'application/wasm'};

async function files(root) {
 const result=[];
 // Linux procfs anchors each lookup to an already-open directory, preventing
 // a renamed ancestor or swapped symlink from redirecting a later lookup.
 async function walk(handle, prefix) {
  const base=`/proc/self/fd/${handle.fd}`;
  for (const entry of await readdir(base,{withFileTypes:true})) {
   const name=prefix ? `${prefix}/${entry.name}` : entry.name;
   const childPath=join(base,entry.name);
   if (entry.isSymbolicLink()) throw new Error('Symbolic links are not supported.');
   if (entry.isDirectory()) {
    const child=await open(childPath,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try { await walk(child,name); } finally { await child.close(); }
   } else if (entry.isFile()) {
    if (result.length >= 64) throw new Error('Too many files.');
    const child=await open(childPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
     const info=await child.stat();
     if (!info.isFile() || info.size > 1_000_000) throw new Error('Invalid file or file too large.');
     const bytes=await child.readFile();
     if (bytes.length > 1_000_000) throw new Error('File too large.');
     result.push({name,bytes});
    } finally { await child.close(); }
   } else throw new Error('Only regular files are supported.');
  }
 }
 const directory=await open(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try { await walk(directory,''); } finally { await directory.close(); }
 return result;
}

/** Final-component symlinks and replacement files are rejected. Ancestor directories
 * must still reside in a trusted, immutable copy inaccessible to agent processes. */
export async function readExpectedFile(file) {
 const handle=await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
 try {
  const current=await handle.stat();
  if (!current.isFile() || current.dev !== file.device || current.ino !== file.inode || current.size > 1_000_000) throw new Error('File changed during packaging.');
  return await handle.readFile();
 } finally { await handle.close(); }
}

export async function packageArtifact(modulesDirectory, entrypoint, assetsDirectory) {
 const modules=Object.create(null);
 for (const file of await files(modulesDirectory)) modules[file.name]=file.bytes.toString('utf8');
 const artifact=validateWorkerArtifact({entrypoint,modules});
 if (assetsDirectory) {
  const assets=Object.create(null);
  for (const file of await files(assetsDirectory)) {
   const ext=file.name.includes('.') ? file.name.split('.').at(-1).toLowerCase() : '';
   assets['/'+file.name]={contentBase64:file.bytes.toString('base64'),contentType:MIME[ext] ?? 'application/octet-stream'};
  }
  await prepareStaticAssets(assets);
  artifact.assets=assets;
 }
 const encoded=JSON.stringify(artifact);
 if (Buffer.byteLength(encoded)>1_100_000) throw new Error('Artifact exceeds the upload request limit.');
 return encoded;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
 const [moduleDir,entrypoint,output,assetDir]=process.argv.slice(2);
 if (!moduleDir || !entrypoint || !output || process.argv.length > 6) {
  console.error('Usage: node scripts/package-prototype-artifact.mjs MODULE_DIR ENTRYPOINT OUTPUT.json [ASSET_DIR]'); process.exitCode=1;
 } else {
  try { await writeFile(output,await packageArtifact(moduleDir,entrypoint,assetDir),{flag:'wx',mode:0o600}); console.log(`Wrote ${output}`); }
  catch { console.error('Could not package artifact: check file types, entrypoint, limits, and output path.'); process.exitCode=1; }
 }
}
