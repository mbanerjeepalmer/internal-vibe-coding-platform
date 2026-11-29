import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';
import { effectiveKitchenSecrets } from '$lib/server/secrets';
import { validateBinding, validateGitTree, type GitHubBinding } from '$lib/server/github-binding';
import { captureGitHubWorkspace } from '$lib/server/github-workspace';
import { diffGitTrees } from '$lib/server/github-diff';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';

/** Read-only preview, not a Git checkout or a push. Never returns file contents. */
export const GET: RequestHandler = async (event) => {
 const { db, app } = await requireAppAccess(event);
 if (app.role !== 'head_chef') throw error(403, 'Only a Head Chef can inspect the GitHub workspace.');
 const row = await db.prepare('SELECT app_id AS appId, repository, branch, base_commit AS baseCommit, base_tree AS baseTree, directory FROM app_github_bindings WHERE app_id = ?').bind(app.id).first<GitHubBinding>();
 if (!row) throw error(404, 'This app does not have a saved GitHub import.');
 try { validateBinding(row); } catch { throw error(500, 'The saved GitHub binding is invalid.'); }
 const secret = await db.prepare("SELECT agent_visible AS agentVisible FROM secrets WHERE kitchen_id = ? AND name = 'GITHUB_TOKEN'").bind(app.kitchenId).first<{agentVisible:number}>();
 if (!secret || secret.agentVisible) throw error(400, 'Set a Kitchen GITHUB_TOKEN with agent access turned off.');
 const token = (await effectiveKitchenSecrets(db, app.kitchenId, event.platform?.env.SECRET_ENCRYPTION_KEY)).GITHUB_TOKEN;
 if (!token || /[\r\n]/.test(token)) throw error(503, 'The GitHub token is invalid.');
 const [owner, repo] = row.repository.split('/');
 const root = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
 const headers = { Authorization: `Bearer ${token}`, Accept:'application/vnd.github+json', 'User-Agent':'vibe-kitchen', 'X-GitHub-Api-Version':'2022-11-28' };
 try {
  const [treeResponse, refResponse, workspace] = await Promise.all([
   fetch(`${root}/git/trees/${row.baseTree}?recursive=1`, {headers, redirect:'error'}),
   fetch(`${root}/git/ref/heads/${row.branch.split('/').map(encodeURIComponent).join('/')}`, {headers, redirect:'error'}),
   captureGitHubWorkspace(getSandboxProvider(), app.id, row.directory)
  ]);
  if (!treeResponse.ok || !refResponse.ok) throw new Error('GitHub lookup failed.');
  const base = validateGitTree(await treeResponse.json(), row.baseTree);
  const ref = await refResponse.json() as {object?:{sha?:unknown}};
  if (typeof ref.object?.sha !== 'string' || !/^[a-f0-9]{40}$/.test(ref.object.sha)) throw new Error('Invalid GitHub ref.');
  return json({repository:row.repository,branch:row.branch,directory:row.directory,baseCommit:row.baseCommit,remoteHead:ref.object.sha,remoteChanged:ref.object.sha !== row.baseCommit,changes:diffGitTrees(base,workspace)});
 } catch {
  throw error(502, 'Could not compare this workspace. Check the sandbox, GitHub access, and supported file types.');
 }
};
