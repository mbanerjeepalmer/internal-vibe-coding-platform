import { validBranch } from './github-pull-request.ts';

export type GitHubBinding = { appId: string; repository: string; branch: string; baseCommit: string; baseTree: string; directory: string };
const oid = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Binding describes the original imported folder and base, not a live Git checkout. */
export function validateBinding(value: GitHubBinding): void {
 if (!value || !UUID.test(value.appId) || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/.test(value.repository) || !validBranch(value.branch) || !oid(value.baseCommit) || !oid(value.baseTree) || !/^github-import-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.directory)) throw new Error('Invalid repository binding.');
}

/** Insert only; replacing an existing binding requires a separately designed migration workflow. */
export async function insertGitHubBinding(db: D1Database, binding: GitHubBinding): Promise<void> {
 validateBinding(binding);
 await db.prepare('INSERT INTO app_github_bindings (app_id, repository, branch, base_commit, base_tree, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  .bind(binding.appId, binding.repository, binding.branch, binding.baseCommit, binding.baseTree, binding.directory, new Date().toISOString(), new Date().toISOString()).run();
}

export type GitTreeEntry = { path: string; mode: '100644'|'100755'|'120000'|'160000'; type: 'blob'|'commit'; sha: string; size?: number };
/** Parse a complete recursive tree; do not mistake a GitHub truncated response for a full tree. */
export function validateGitTree(value: unknown, expectedTree: string): GitTreeEntry[] {
 if (!oid(expectedTree) || !value || typeof value !== 'object') throw new Error('Invalid Git tree.');
 const object = value as { sha?: unknown; truncated?: unknown; tree?: unknown };
 if (object.sha !== expectedTree || object.truncated !== false || !Array.isArray(object.tree) || object.tree.length > 10000) throw new Error('Git tree is incomplete or invalid.');
 const paths = new Set<string>(); const result: GitTreeEntry[] = [];
 for (const e of object.tree) {
  if (!e || typeof e !== 'object' || typeof e.path !== 'string' || !e.path || e.path.length > 512 || e.path.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(e.path) || e.path.split('/').some((p: string) => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') || paths.has(e.path) || !oid(e.sha)) throw new Error('Git tree contains an invalid entry.');
  paths.add(e.path);
  if (e.type === 'tree' && e.mode === '040000') continue;
  if (!((e.type === 'blob' && ['100644', '100755', '120000'].includes(e.mode)) || (e.type === 'commit' && e.mode === '160000'))) throw new Error('Git tree contains an unsupported entry.');
  if (e.size !== undefined && (!Number.isSafeInteger(e.size) || e.size < 0)) throw new Error('Git tree has an invalid size.');
  result.push({ path:e.path, mode:e.mode, type:e.type, sha:e.sha, ...(e.size === undefined ? {} : {size:e.size}) });
 }
 return result;
}
