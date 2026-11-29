import { prepareStaticAssets, type StaticAssets } from './trusted-worker-assets.ts';
import { validateWorkerArtifact, type WorkerArtifact } from './trusted-worker-upload.ts';

/** Copy prebuilt bytes into a bounded immutable control-plane artifact.
 * This does not build code, persist artifacts or attest their origin. */
export async function stagePrototypeArtifact(input: unknown): Promise<{
 artifact: WorkerArtifact; assets?: StaticAssets; sha256: string;
}> {
 let value: unknown;
 // Detach from a caller's mutable objects before doing asynchronous work.
 try { value = JSON.parse(JSON.stringify(input)); } catch { throw new Error('Invalid artifact.'); }
 if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid artifact.');
 const raw = value as Record<string, unknown>;
 const source = typeof raw.moduleSource === 'string'
  ? {entrypoint:'worker.js', modules:{'worker.js':raw.moduleSource}}
  : value;
 const checked = validateWorkerArtifact(source);
 const modules = Object.freeze(Object.fromEntries(Object.entries(checked.modules).sort(([a],[b])=>a.localeCompare(b))));
 const artifact = Object.freeze({entrypoint:checked.entrypoint, modules});
 let assets: StaticAssets | undefined;
 if ('assets' in raw) {
  const prepared = await prepareStaticAssets(raw.assets);
  assets = Object.freeze(Object.fromEntries([...prepared].sort(([a],[b])=>a.localeCompare(b)).map(([path, entry])=>[
   path, Object.freeze({contentBase64:entry.asset.contentBase64,contentType:entry.asset.contentType})
  ])));
 }
 const bytes = new TextEncoder().encode(JSON.stringify({artifact,...(assets ? {assets} : {})}));
 if (bytes.byteLength > 1_100_000) throw new Error('Artifact too large.');
 const digest = await crypto.subtle.digest('SHA-256', bytes);
 const sha256 = Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('');
 return Object.freeze({artifact,assets,sha256});
}
