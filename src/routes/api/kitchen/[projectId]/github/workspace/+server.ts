import { error, json } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAppAccess } from '$lib/server/authz';
import { effectiveKitchenSecrets } from '$lib/server/secrets';
import { validateBinding, validateGitTree, type GitHubBinding } from '$lib/server/github-binding';
import { captureGitHubWorkspace } from '$lib/server/github-workspace';
import { diffGitTrees } from '$lib/server/github-diff';
import { publishGitHubChanges, type GitHubChange } from '$lib/server/github-commit';
import { getSandboxProvider } from '$lib/server/opencode/sandbox';
import { gitHubReviewHash } from '$lib/server/github-review';

async function plan(event: RequestEvent) {
 const { db, app } = await requireAppAccess(event);
 if (app.role !== 'head_chef') throw error(403, 'Only a Head Chef can use GitHub workspace sync.');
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
  // Capture intentionally skips these generated directories. Refuse to infer
  // deletions if the original repository actually tracks any of their files.
  const ignored = new Set(['.git','node_modules','.wrangler','.svelte-kit','.next','dist','build','.cache']);
  if (base.some(entry => entry.path.split('/').some(part => ignored.has(part)))) throw new Error('The repository tracks files omitted by capture.');
  const ref = await refResponse.json() as {object?:{sha?:unknown}};
  if (typeof ref.object?.sha !== 'string' || !/^[a-f0-9]{40}$/.test(ref.object.sha)) throw new Error('Invalid GitHub ref.');
  const differences = diffGitTrees(base, workspace);
  const contents = new Map(workspace.map(file => [file.path, file]));
  const changes: GitHubChange[] = differences.map(diff => diff.kind === 'deleted' ? {path:diff.path,content:null} : {path:diff.path,content:contents.get(diff.path)!.content,encoding:'base64',mode:contents.get(diff.path)!.mode});
  const hash = await gitHubReviewHash(row.repository,row.branch,row.baseCommit,ref.object.sha,changes);
  return {db,app,row,token,remoteHead:ref.object.sha,differences,changes,hash};
 } catch {
  throw error(502, 'Could not compare this workspace. Check the sandbox, GitHub access, and supported file types.');
 }
}

export const GET: RequestHandler = async (event) => {
 const p = await plan(event);
 return json({repository:p.row.repository,branch:p.row.branch,directory:p.row.directory,baseCommit:p.row.baseCommit,remoteHead:p.remoteHead,remoteChanged:p.remoteHead !== p.row.baseCommit,changes:p.differences,reviewHash:p.hash,files:p.changes});
};

/** Explicit reviewed publish; recaptures all files before a non-forced update. */
export const POST: RequestHandler = async (event) => {
 const length = Number(event.request.headers.get('content-length') ?? 0);
 if (!Number.isFinite(length) || length > 4096) throw error(413, 'Request is too large.');
 const reader = event.request.body?.getReader();
 if (!reader) throw error(400, 'Missing request body.');
 const chunks:Uint8Array[]=[]; let count=0;
 try { while (true) { const {done,value}=await reader.read(); if (done) break; count+=value.length; if (count>4096) {await reader.cancel();throw error(413,'Request is too large.');} chunks.push(value); } }
 finally { reader.releaseLock(); }
 const bytes=new Uint8Array(count);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
 const raw = new TextDecoder().decode(bytes);
 let body: {reviewHash?:unknown;message?:unknown};
 try { body = JSON.parse(raw); } catch { throw error(400, 'Invalid JSON.'); }
 if (!body || typeof body.reviewHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.reviewHash) || typeof body.message !== 'string' || !body.message.trim() || body.message.length > 256 || /[\r\n]/.test(body.message)) throw error(400, 'Invalid review or commit message.');
 const p = await plan(event);
 if (p.hash !== body.reviewHash) throw error(409, 'Workspace or GitHub branch changed since review. Compare again.');
 if (p.remoteHead !== p.row.baseCommit) throw error(409, 'Remote branch has changed since import. Resolve the conflict before publishing.');
 if (!p.changes.length) throw error(400, 'There are no changes to publish.');
 let result;
 try { result = await publishGitHubChanges({repository:p.row.repository,branch:p.row.branch,expectedHead:p.row.baseCommit,message:body.message,changes:p.changes},p.token); }
 catch { throw error(502, 'Could not publish to GitHub. The remote branch may have changed. Compare again.'); }
 // Until source snapshots are transactionally tied to a commit, do not move
 // the stored base: an older restored snapshot could otherwise look like new
 // deletions against the advanced base. Future sync will report a conflict.
 return json({published:true,sha:result.sha,bindingUpdated:false,message:'Published to GitHub. Further sync is paused until the workspace base is reconciled; save the app snapshot to preserve uncommitted work.'},{status:201});
};
