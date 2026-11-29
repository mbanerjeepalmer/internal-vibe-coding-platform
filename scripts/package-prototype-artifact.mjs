#!/usr/bin/env node
/** Package *already built* modules and optional assets; never runs repo code.
 * Usage: node scripts/package-prototype-artifact.mjs MODULE_DIR ENTRYPOINT OUTPUT.json [ASSET_DIR]
 */
import { readdir, readFile, lstat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateWorkerArtifact } from '../src/lib/server/trusted-worker-upload.ts';
import { prepareStaticAssets } from '../src/lib/server/trusted-worker-assets.ts';

const MIME = {html:'text/html', css:'text/css', js:'application/javascript', mjs:'application/javascript', json:'application/json', svg:'image/svg+xml', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', ico:'image/x-icon', woff:'font/woff', woff2:'font/woff2', txt:'text/plain', wasm:'application/wasm'};

async function files(root) {
 const result=[];
 async function walk(dir) {
  for (const entry of await readdir(dir,{withFileTypes:true})) {
   const path=join(dir,entry.name);
   if (entry.isSymbolicLink()) throw new Error('Symbolic links are not supported.');
   if (entry.isDirectory()) await walk(path);
   else if (entry.isFile()) {
    if (result.length >= 64) throw new Error('Too many files.');
    const info = await lstat(path);
    if (info.size > 1_000_000) throw new Error('File too large.');
    result.push({path,name:relative(root,path).replaceAll('\\\\','/')});
   } else throw new Error('Only regular files are supported.');
  }
 }
 await walk(root);
 return result;
}

export async function packageArtifact(modulesDirectory, entrypoint, assetsDirectory) {
 const modules=Object.create(null);
 for (const file of await files(modulesDirectory)) modules[file.name]=await readFile(file.path,'utf8');
 const artifact=validateWorkerArtifact({entrypoint,modules});
 if (assetsDirectory) {
  const assets=Object.create(null);
  for (const file of await files(assetsDirectory)) {
   const ext=file.name.includes('.') ? file.name.split('.').at(-1).toLowerCase() : '';
   assets['/'+file.name]={contentBase64:(await readFile(file.path)).toString('base64'),contentType:MIME[ext] ?? 'application/octet-stream'};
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
