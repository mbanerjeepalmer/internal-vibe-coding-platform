/**
 * Capture a bounded, explicit set of regular files from an imported directory.
 * The GitHub credential remains outside the sandbox. The returned files are
 * untrusted and must be validated/reviewed before any publication.
 */
import { safePath } from './github-commit.ts';
import { gitBlobOid, type WorkspaceEntry } from './github-diff.ts';

const SCRIPT = String.raw`
import base64, json, os, stat, sys
root=sys.argv[1]
rootfd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
items=[]; total=0
skip={'.git','node_modules','.wrangler','.svelte-kit','.next','dist','build','.cache'}
for current, dirs, files, fd in os.fwalk('.', topdown=True, follow_symlinks=False, dir_fd=rootfd):
 dirs.sort(); files.sort()
 for name in list(dirs):
  mode=os.stat(name,dir_fd=fd,follow_symlinks=False).st_mode
  if stat.S_ISLNK(mode): raise ValueError('Symlink directory is unsupported')
  if name in skip: dirs.remove(name)
 for name in files:
  relative=os.path.relpath(os.path.join(current,name),'.').replace(os.sep,'/')
  st=os.stat(name,dir_fd=fd,follow_symlinks=False)
  if not stat.S_ISREG(st.st_mode): raise ValueError('Non-regular file is unsupported')
  handle=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=fd)
  with os.fdopen(handle,'rb') as f:
   st=os.fstat(f.fileno())
   if not stat.S_ISREG(st.st_mode): raise ValueError('Non-regular file is unsupported')
   data=f.read(1048577)
  total+=len(data)
  if len(data)>1048576 or total>1048576 or len(items)>=100: raise ValueError('Workspace exceeds capture limit')
  items.append({'path':relative,'mode':'100755' if st.st_mode & 0o111 else '100644','content':base64.b64encode(data).decode('ascii')})
os.close(rootfd)
print(json.dumps(items,separators=(',',':')))
`;

export type CapturedFile = WorkspaceEntry & { content: string };
export async function captureGitHubWorkspace(provider: { executeProjectCommand(id: string, cmd: string): Promise<{exitCode:number;output:string}> }, appId: string, directory: string): Promise<CapturedFile[]> {
 if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId) || !/^github-import-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(directory)) throw new Error('Invalid workspace binding.');
 const script = btoa(SCRIPT);
 const result = await provider.executeProjectCommand(appId, `python3 -c "import base64;exec(base64.b64decode('${script}'))" '${directory}'`);
 if (result.exitCode !== 0 || result.output.length > 1_500_000) throw new Error('Workspace capture failed or exceeded the limit.');
 let raw: unknown; try { raw = JSON.parse(result.output); } catch { throw new Error('Workspace capture returned invalid data.'); }
 if (!Array.isArray(raw) || raw.length > 100) throw new Error('Invalid workspace capture.');
 const seen = new Set<string>(); let total = 0; const files: CapturedFile[] = [];
 for (const entry of raw) {
  if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || !safePath(entry.path) || seen.has(entry.path) || !['100644','100755'].includes(entry.mode) || typeof entry.content !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(entry.content)) throw new Error('Workspace contains an unsafe or unsupported entry.');
  const binary = atob(entry.content); total += binary.length;
  if (total > 1048576) throw new Error('Workspace exceeds capture limit.');
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0)); seen.add(entry.path);
  files.push({path:entry.path, mode:entry.mode, content:entry.content, sha:await gitBlobOid(bytes)});
 }
 return files;
}
