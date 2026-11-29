/** Static-asset upload for the isolated prototype. No project code runs here.
 * Input is prebuilt data, never a path to read or a user-supplied upload URL.
 */
export type StaticAsset = { contentBase64: string; contentType: string };
export type StaticAssets = Record<string, StaticAsset>;

type AssetEntry = { hash: string; size: number; asset: StaticAsset };

export async function prepareStaticAssets(input: unknown): Promise<Map<string, AssetEntry>> {
 if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid assets.');
 const entries = Object.entries(input);
 if (!entries.length || entries.length > 64) throw new Error('Invalid assets.');
 const result = new Map<string, AssetEntry>();
 let total = 0;
 for (const [path, raw] of entries) {
  if (!/^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(path) || path.split('/').some((s) => s === '.' || s === '..') || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid asset.');
  const asset = raw as Partial<StaticAsset>;
  if (typeof asset.contentBase64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(asset.contentBase64) || typeof asset.contentType !== 'string' || !/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+(?:;\s*charset=[a-zA-Z0-9_-]+)?$/.test(asset.contentType) || asset.contentType.length > 100) throw new Error('Invalid asset.');
  const decoded = Uint8Array.from(atob(asset.contentBase64), c => c.charCodeAt(0));
  total += decoded.length;
  if (total > 750_000) throw new Error('Assets too large.');
  // Cloudflare hashes base64 bytes + extension; do not trust client hashes.
  const filename = path.split('/').at(-1)!;
  const extension = filename.includes('.') ? filename.slice(filename.lastIndexOf('.') + 1) : '';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(asset.contentBase64 + extension));
  const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  result.set(path, { hash, size: decoded.length, asset: asset as StaticAsset });
 }
 return result;
}

export async function uploadStaticAssets(accountId: string, script: string, apiToken: string, assets: Map<string, AssetEntry>, request: typeof fetch): Promise<string> {
 const root = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers`;
 const manifest = Object.fromEntries([...assets].map(([path, entry]) => [path, {hash: entry.hash, size: entry.size}]));
 const session = await request(`${root}/scripts/${script}/assets-upload-session`, {method:'POST', headers:{Authorization:`Bearer ${apiToken}`, 'Content-Type':'application/json'}, body:JSON.stringify({manifest}), redirect:'error'});
 if (!session.ok) throw new Error(`Asset session failed (HTTP ${session.status}).`);
 const data = await session.json() as {success?:boolean; result?:{jwt?:unknown; buckets?:unknown}};
 if (data.success !== true || !data.result || typeof data.result.jwt !== 'string' || !data.result.jwt || !Array.isArray(data.result.buckets)) throw new Error('Invalid asset session.');
 const available = new Map([...assets.values()].map(a => [a.hash, a.asset]));
 const seen = new Set<string>();
 let completion: string | undefined = data.result.buckets.length === 0 ? data.result.jwt : undefined;
 for (const bucket of data.result.buckets) {
  if (!Array.isArray(bucket) || bucket.length === 0 || bucket.length > available.size) throw new Error('Invalid asset bucket.');
  const form = new FormData();
  for (const hash of bucket) {
   if (typeof hash !== 'string' || !available.has(hash) || seen.has(hash)) throw new Error('Invalid asset bucket.');
   seen.add(hash);
   const asset = available.get(hash)!;
   form.set(hash, new Blob([asset.contentBase64], {type:asset.contentType}), hash);
  }
  const response = await request(`${root}/assets/upload?base64=true`, {method:'POST', headers:{Authorization:`Bearer ${data.result.jwt}`}, body:form, redirect:'error'});
  if (!response.ok) throw new Error(`Asset upload failed (HTTP ${response.status}).`);
  const uploaded = await response.json() as {success?: boolean; result?:{jwt?:unknown}};
  if (uploaded.success !== true) throw new Error('Asset upload failed.');
  if (typeof uploaded.result?.jwt === 'string' && uploaded.result.jwt) completion = uploaded.result.jwt;
 }
 if (!completion) throw new Error('Asset upload did not complete.');
 return completion;
}
