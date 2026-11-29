import { validBranch } from './github-pull-request.ts';

/** A bounded, explicitly supplied set of UTF-8 files, not an implicit workspace scan. */
export type GitHubChange = { path: string; content: string | null; encoding?: 'utf-8' | 'base64'; mode?: '100644' | '100755' };
export type GitHubCommitInput = { repository: string; branch: string; expectedHead: string; message: string; changes: GitHubChange[] };
const oid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);

/** Block secret-bearing names and git internals at any depth. This is not a secret scanner. */
export function safePath(path: string): boolean {
 if (!path || path.length > 512 || path.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(path)) return false;
 const parts = path.split('/');
 return parts.every(p => p !== '' && p !== '.' && p !== '..' && p.toLowerCase() !== '.git' &&
  !/^\.env(?:\.|$)/i.test(p) && !/^\.dev\.vars(?:\.|$)/i.test(p) &&
  !/\.(?:pem|key|p12|pfx)$/i.test(p));
}

export function validateGitHubCommit(input: GitHubCommitInput): void {
 if (!input || typeof input.repository !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/.test(input.repository)) throw new Error('Invalid repository.');
 if (typeof input.branch !== 'string' || !validBranch(input.branch)) throw new Error('Invalid branch.');
 if (!oid(input.expectedHead)) throw new Error('Invalid expected commit.');
 if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 256 || /[\r\n]/.test(input.message)) throw new Error('Invalid commit message.');
 if (!Array.isArray(input.changes) || input.changes.length < 1 || input.changes.length > 100) throw new Error('Provide between 1 and 100 changes.');
 let size = 0; const names = new Set<string>();
 for (const file of input.changes) {
  if (!file || typeof file.path !== 'string' || !safePath(file.path) || names.has(file.path) || !(typeof file.content === 'string' || file.content === null)) throw new Error('Invalid or duplicate file path or content.');
  if (file.mode !== undefined && file.mode !== '100644' && file.mode !== '100755') throw new Error('Unsupported file mode.');
  if (file.encoding !== undefined && file.encoding !== 'utf-8' && file.encoding !== 'base64') throw new Error('Unsupported file encoding.');
  if (file.content === null && (file.encoding !== undefined || file.mode !== undefined)) throw new Error('Deleted files cannot specify mode or encoding.');
  names.add(file.path);
  if (file.content !== null && file.encoding === 'base64') {
   if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.content)) throw new Error('Invalid base64 content.');
   size += (file.content.length / 4) * 3 - (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0);
  } else if (file.content !== null) size += new TextEncoder().encode(file.content).byteLength;
  if (size > 1024 * 1024) throw new Error('Changes exceed 1 MB.');
 }
}

/**
 * Publishes exactly the supplied file changes. The caller must authorize the app,
 * obtain the expected head from a previously inspected state, and obtain explicit
 * user intent to publish. Token and GitHub operations stay outside agent sandbox.
 * Ref updates are never forced; a competing update fails instead of being overwritten.
 */
export async function publishGitHubChanges(input: GitHubCommitInput, token: string, request: typeof fetch = fetch): Promise<{sha: string; tree: string}> {
 validateGitHubCommit(input);
 if (!token || /[\r\n]/.test(token)) throw new Error('Invalid GitHub token.');
 const [owner, repo] = input.repository.split('/');
 const root = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
 const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'vibe-kitchen', 'X-GitHub-Api-Version': '2022-11-28' };
 const api = async (path: string, method = 'GET', payload?: unknown): Promise<Record<string, unknown>> => {
  let response: Response;
  try { response = await request(root + path, { method, headers, redirect: 'error', ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }); }
  catch { throw new Error('GitHub request failed.'); }
  if (!response.ok) throw new Error(`GitHub request failed (HTTP ${response.status}).`);
  const value = await response.json();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('GitHub returned an invalid response.');
  return value as Record<string, unknown>;
 };
 const refPath = `/git/ref/heads/${input.branch.split('/').map(encodeURIComponent).join('/')}`;
 const ref = await api(refPath);
 if (!ref.object || typeof ref.object !== 'object' || (ref.object as {sha?: unknown}).sha !== input.expectedHead) throw new Error('Branch changed on GitHub. Refresh before publishing.');
 const parent = await api(`/git/commits/${input.expectedHead}`);
 const treeSha = parent.tree && typeof parent.tree === 'object' ? (parent.tree as {sha?: unknown}).sha : undefined;
 if (!oid(treeSha)) throw new Error('GitHub returned an invalid parent tree.');
 const entries: Array<Record<string, unknown>> = [];
 for (const change of input.changes) {
  if (change.content === null) entries.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
  else {
   const blob = await api('/git/blobs', 'POST', { content: change.content, encoding: change.encoding ?? 'utf-8' });
   if (!oid(blob.sha)) throw new Error('GitHub returned an invalid blob.');
   entries.push({ path: change.path, mode: change.mode ?? '100644', type: 'blob', sha: blob.sha });
  }
 }
 const tree = await api('/git/trees', 'POST', { base_tree: treeSha, tree: entries });
 if (!oid(tree.sha)) throw new Error('GitHub returned an invalid tree.');
 const commit = await api('/git/commits', 'POST', { message: input.message.trim(), tree: tree.sha, parents: [input.expectedHead] });
 if (!oid(commit.sha)) throw new Error('GitHub returned an invalid commit.');
 await api(`/git/refs/heads/${input.branch.split('/').map(encodeURIComponent).join('/')}`, 'PATCH', { sha: commit.sha, force: false });
 return { sha: commit.sha, tree: tree.sha };
}
