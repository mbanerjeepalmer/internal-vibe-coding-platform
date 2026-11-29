import { safePath } from './github-commit.ts';
import type { GitTreeEntry } from './github-binding.ts';

export type WorkspaceEntry = { path: string; mode: '100644' | '100755'; sha: string };
export type GitDifference = { path: string; kind: 'added' | 'modified' | 'deleted'; oldMode?: '100644' | '100755'; newMode?: '100644' | '100755'; oldSha?: string; newSha?: string };
const oid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);

/** Git hashes the blob header and raw bytes; this works for binary data too. */
export async function gitBlobOid(bytes: Uint8Array): Promise<string> {
 if (!(bytes instanceof Uint8Array) || bytes.byteLength > 1024 * 1024) throw new Error('Invalid or oversized file.');
 const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
 const payload = new Uint8Array(header.byteLength + bytes.byteLength);
 payload.set(header); payload.set(bytes, header.byteLength);
 const hash = await crypto.subtle.digest('SHA-1', payload);
 return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Compare trusted, complete manifests; callers must prove workspace enumeration
 * completed, use Git blob IDs, and bind the compared base to the app. Refuse
 * symlinks/submodules rather than misinterpret them as files or deletions.
 * Never call this with a partial listing, or use its result to auto-push.
 */
export function diffGitTrees(base: GitTreeEntry[], workspace: WorkspaceEntry[]): GitDifference[] {
 if (!Array.isArray(base) || !Array.isArray(workspace) || base.length > 10000 || workspace.length > 10000) throw new Error('Invalid or oversized manifest.');
 const oldFiles = new Map<string, WorkspaceEntry>(); const newFiles = new Map<string, WorkspaceEntry>();
 for (const item of base) {
  if (!item || typeof item.path !== 'string' || !safePath(item.path) || item.type !== 'blob' || !['100644','100755'].includes(item.mode) || !oid(item.sha) || oldFiles.has(item.path)) throw new Error('Base contains unsupported or unsafe entries.');
  oldFiles.set(item.path, { path:item.path, mode:item.mode as WorkspaceEntry['mode'], sha:item.sha });
 }
 for (const item of workspace) {
  if (!item || typeof item.path !== 'string' || !safePath(item.path) || !['100644','100755'].includes(item.mode) || !oid(item.sha) || newFiles.has(item.path)) throw new Error('Workspace contains unsupported or unsafe entries.');
  newFiles.set(item.path,item);
 }
 const paths = [...new Set([...oldFiles.keys(),...newFiles.keys()])].sort();
 const changes: GitDifference[] = [];
 for (const path of paths) {
  const old=oldFiles.get(path), current=newFiles.get(path);
  if (!old && current) changes.push({path,kind:'added',newMode:current.mode,newSha:current.sha});
  else if (old && !current) changes.push({path,kind:'deleted',oldMode:old.mode,oldSha:old.sha});
  else if (old && current && (old.sha !== current.sha || old.mode !== current.mode)) changes.push({path,kind:'modified',oldMode:old.mode,oldSha:old.sha,newMode:current.mode,newSha:current.sha});
 }
 return changes;
}
