// Isolated development-only implementation of the workspace RPC contract.
// Not exported by the production Worker or configured in wrangler.jsonc.
import { DurableObject } from 'cloudflare:workers';

const ROOT = '/workspace/project';
const SCRIPT = String.raw`
import sys, os, json, base64, tarfile, io, stat, shutil, re
root = '/workspace/project'
request = json.load(sys.stdin)
action = request['action']
NOFOLLOW = os.O_NOFOLLOW | os.O_CLOEXEC
DIR = os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW
def parts(path):
    if not isinstance(path, str) or path.startswith('/') or '\x00' in path: raise ValueError('invalid path')
    chunks = [p for p in path.split('/') if p and p != '.']
    if '..' in chunks: raise ValueError('invalid path')
    return chunks
def directory(chunks):
    fd = os.open(root, DIR)
    try:
        for name in chunks:
            nextfd = os.open(name, DIR, dir_fd=fd)
            os.close(fd)
            fd = nextfd
        return fd
    except:
        os.close(fd)
        raise
if action == 'restore':
    destination = root
    root = destination + '.restore'
    # A previous interrupted restore left only disposable staging data.
    # Never remove or replace a symlink or non-directory here.
    if os.path.lexists(root):
        if os.path.islink(root) or not os.path.isdir(root): raise ValueError('invalid staging path')
        shutil.rmtree(root)
    os.mkdir(root, 0o700)
    data = base64.b64decode(request['data'], validate=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
        members = archive.getmembers()
        if len(members) > 10000 or sum(max(x.size,0) for x in members) > 64*1024*1024: raise ValueError('snapshot too large')
        seen = set()
        for member in members:
            chunks = parts(member.name)
            if not chunks:
                if member.isdir(): continue
                raise ValueError('invalid snapshot entry')
            name = '/'.join(chunks)
            if name in seen or not (member.isfile() or member.isdir()): raise ValueError('unsupported snapshot entry')
            seen.add(name)
        for member in members:
            chunks = parts(member.name)
            if not chunks: continue
            fd = directory([])
            try:
                for component in chunks[:-1] if member.isfile() else chunks:
                    try: os.mkdir(component, 0o700, dir_fd=fd)
                    except FileExistsError: pass
                    nextfd = os.open(component, DIR, dir_fd=fd)
                    os.close(fd); fd = nextfd
                if member.isfile():
                    child = os.open(chunks[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NONBLOCK | NOFOLLOW, 0o600, dir_fd=fd)
                    with os.fdopen(child, 'wb') as output, archive.extractfile(member) as source:
                        while True:
                            chunk = source.read(65536)
                            if not chunk: break
                            output.write(chunk)
                        os.fchmod(output.fileno(), member.mode & 0o777)
            finally: os.close(fd)
    # The original project must still be empty; never replace live work.
    os.rmdir(destination)
    os.rename(root, destination)
elif action == 'guidance':
    fd = directory([])
    try:
        agentfd = os.open('AGENTS.md', os.O_RDWR | os.O_CREAT | os.O_NONBLOCK | NOFOLLOW, 0o600, dir_fd=fd)
        with os.fdopen(agentfd, 'r+') as agent:
            if not stat.S_ISREG(os.fstat(agent.fileno()).st_mode): raise ValueError('regular file required')
            guidance_notice = 'Always load the general-guidance skill before responding.'
            if guidance_notice not in agent.read():
                agent.write('\n\n' + guidance_notice + '\n')
        for component in ['.opencode', 'skills']:
            try: os.mkdir(component, 0o700, dir_fd=fd)
            except FileExistsError: pass
            nextfd = os.open(component, DIR, dir_fd=fd)
            os.close(fd); fd = nextfd
        for name in os.listdir(fd):
            if not name.startswith('kitchen-'): continue
            try: shutil.rmtree(name, dir_fd=fd)
            except OSError: os.unlink(name, dir_fd=fd)
        skills = request.get('skills') or []
        if len(skills) > 100: raise ValueError('too many skills')
        items = [('general-guidance', '---\nname: general-guidance\ndescription: Follow the kitchen guidance.\n---\n\n# General guidance\n\n' + (request.get('guidance') or 'No general guidance has been set.') + '\n')]
        for skill in skills:
            ident = re.sub(r'[^a-zA-Z0-9-]', '-', skill['id'])
            if not ident or len(ident) > 128 or len(skill['content']) > 100000: raise ValueError('invalid skill')
            items.append(('kitchen-' + ident, skill['content']))
        if len(set(name for name, _ in items)) != len(items): raise ValueError('duplicate skills')
        for name, content in items:
            try: os.mkdir(name, 0o700, dir_fd=fd)
            except FileExistsError: pass
            skillfd = os.open(name, DIR, dir_fd=fd)
            try:
                child = os.open('SKILL.md', os.O_WRONLY | os.O_CREAT | os.O_NONBLOCK | NOFOLLOW, 0o600, dir_fd=skillfd)
                with os.fdopen(child, 'w') as out:
                    if not stat.S_ISREG(os.fstat(out.fileno()).st_mode): raise ValueError('regular file required')
                    os.ftruncate(out.fileno(), 0); out.write(content)
            finally: os.close(skillfd)
    finally: os.close(fd)
elif action == 'list':
    chunks = parts(request['path']); fd = directory(chunks); out = []
    try:
        with os.scandir(fd) as entries:
            for entry in entries:
                if entry.is_symlink(): continue
                st = entry.stat(follow_symlinks=False)
                out.append(dict(name=entry.name, path='/'.join(chunks+[entry.name]), isDir=stat.S_ISDIR(st.st_mode), size=st.st_size))
    finally: os.close(fd)
    print(json.dumps(sorted(out, key=lambda x: (not x['isDir'], x['name']))))
elif action == 'write':
    chunks = parts(request['path'])
    if not chunks: raise ValueError('filename required')
    fd = directory(chunks[:-1])
    try:
        child = os.open(chunks[-1], os.O_WRONLY | os.O_CREAT | os.O_NONBLOCK | NOFOLLOW, 0o600, dir_fd=fd)
        with os.fdopen(child, 'wb') as output:
            if not stat.S_ISREG(os.fstat(output.fileno()).st_mode): raise ValueError('regular file required')
            os.ftruncate(output.fileno(), 0)
            output.write(base64.b64decode(request['data'], validate=True))
    finally: os.close(fd)
elif action == 'export':
    result = io.BytesIO()
    excluded = {'.git','node_modules','.wrangler','dist','build','.svelte-kit','.next','.cache','.turbo'}
    count = 0; total = 0
    with tarfile.open(fileobj=result, mode='w:gz') as archive:
        def walk(fd, prefix):
            global count, total
            with os.scandir(fd) as entries:
                names = sorted(entry.name for entry in entries)
            for name in names:
                if name in excluded or name == '.env' or name.startswith('.env.') or name == '.dev.vars' or name.startswith('.dev.vars.'): continue
                try: child = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW, dir_fd=fd)
                except OSError: continue
                try:
                    st = os.fstat(child); name_in_archive = '/'.join(prefix+[name]); count += 1
                    if count > 10000: raise ValueError('too many entries')
                    if stat.S_ISDIR(st.st_mode):
                        info = tarfile.TarInfo(name_in_archive); info.type = tarfile.DIRTYPE; info.mode = st.st_mode & 0o777
                        archive.addfile(info); walk(child, prefix+[name])
                    elif stat.S_ISREG(st.st_mode):
                        total += st.st_size
                        if total > 64*1024*1024: raise ValueError('source too large')
                        info = tarfile.TarInfo(name_in_archive); info.size = st.st_size; info.mode = st.st_mode & 0o777
                        with os.fdopen(os.dup(child), 'rb') as source: archive.addfile(info, source)
                finally: os.close(child)
        fd = directory([])
        try: walk(fd, [])
        finally: os.close(fd)
    print(base64.b64encode(result.getvalue()).decode())
`;

function base64(bytes: Uint8Array): string {
  let output = '';
  for (let i = 0; i < bytes.length; i += 32768) output += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(output);
}
function unbase64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

export class WorkspaceSandbox extends DurableObject {
  private queue: Promise<unknown> = Promise.resolve();
  private container(): Container {
    if (!this.ctx.container) throw new Error('Workspace container is unavailable');
    return this.ctx.container;
  }
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }
  private async run(argv: string[], options?: ContainerExecOptions): Promise<{ exitCode: number; output: string }> {
    const process = await this.container().exec(argv, options);
    const result = await process.output();
    return { exitCode: result.exitCode, output: new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr) };
  }
  private async fs(action: string, data: Record<string, unknown>): Promise<string> {
    const process = await this.container().exec(['python3', '-c', SCRIPT], { stdin: 'pipe' });
    if (!process.stdin) throw new Error('Workspace stdin is unavailable');
    const writer = process.stdin.getWriter();
    await writer.write(new TextEncoder().encode(JSON.stringify({ action, ...data })));
    await writer.close();
    const result = await process.output();
    if (result.exitCode !== 0) throw new Error('Workspace file operation failed');
    return new TextDecoder().decode(result.stdout).trim();
  }
  async needsProvisioning(): Promise<boolean> {
    const ready = await this.ctx.storage.get<boolean>('workspace-ready');
    if (ready && !this.container().running) throw new Error('Workspace stopped unexpectedly; restore from a saved source snapshot before proceeding');
    return !ready;
  }
  async provision(snapshot: Uint8Array | null): Promise<void> {
    return this.exclusive(async () => {
      if (await this.ctx.storage.get<boolean>('workspace-ready')) return;
      const container = this.container();
      // Never restore into a live, previously started container: an agent or
      // background shell there could race filesystem setup. Recovery requires
      // an explicitly stopped/destroyed experimental container.
      if (container.running) throw new Error('Uninitialized workspace container is running; stop it before retrying provisioning');
      const image = (container as Container & { images?: { agent?: string } }).images?.agent;
      if (!container.running) {
        if (!image) throw new Error('Workspace image is not configured');
        container.start({ image, enableInternet: true });
      }
      try {
        const create = await this.run(['mkdir', '-p', ROOT]);
        if (create.exitCode) throw new Error('Could not create the workspace');
        if (snapshot) await this.fs('restore', { data: base64(snapshot) });
        else {
          const seed = await this.run(['sh', '-c', "test -f index.js || printf 'export default {fetch(){return new Response(\"Hello from Vibe Kitchen\")}}' > index.js; test -f wrangler.jsonc || printf '{\"name\":\"vibe-workspace\",\"main\":\"index.js\",\"compatibility_date\":\"2026-11-22\"}' > wrangler.jsonc"], { cwd: ROOT });
          if (seed.exitCode) throw new Error('Could not initialize the workspace');
        }
        await this.ctx.storage.put('workspace-ready', true);
      } catch (error) {
        // Only the container created in this call is eligible for cleanup;
        // no agent-facing operations can run before workspace-ready is set.
        // The durable source snapshot remains untouched for a later retry.
        // Clear the marker before destroying in case the write committed but
        // its response was interrupted. On a storage failure leave it running.
        await this.ctx.storage.delete('workspace-ready');
        await container.destroy();
        throw error;
      }
    });
  }
  async start(options: { environment?: Record<string, string>; kitchenGuidance?: string; kitchenSkills?: Array<{ id: string; content: string }> }): Promise<void> {
    if (!this.container().running || !await this.ctx.storage.get<boolean>('workspace-ready')) throw new Error('Workspace is not ready');
    if (options.kitchenGuidance !== undefined) await this.exclusive(() => this.fs('guidance', { guidance: options.kitchenGuidance, skills: options.kitchenSkills }));
    // Do not log the environment or put its values in shell arguments.
    const started = await this.run(['sh', '-c', 'pgrep -f "[o]pencode serve" >/dev/null || (nohup opencode serve --port 4096 --hostname 0.0.0.0 >/tmp/opencode.log 2>&1 </dev/null &)'], { cwd: ROOT, env: options.environment });
    if (started.exitCode) throw new Error('Could not start the coding agent');
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const response = await this.container().getTcpPort(4096).fetch(new Request('http://sandbox.internal/api/health'));
        if (response.ok) return;
      } catch { /* server is still starting */ }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('Coding agent did not become ready');
  }
  async isRunning(): Promise<boolean> { return this.container().running; }
  async proxy(port: number, request: Request): Promise<Response> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return new Response('Invalid port', { status: 400 });
    if (!this.container().running || !await this.ctx.storage.get<boolean>('workspace-ready')) return new Response('Workspace is not running', { status: 503 });
    return this.container().getTcpPort(port).fetch(request);
  }
  async execute(command: string): Promise<{ exitCode: number; output: string }> {
    if (!this.container().running || !await this.ctx.storage.get<boolean>('workspace-ready')) throw new Error('Workspace is not running');
    return this.run(['sh', '-lc', command], { cwd: ROOT });
  }
  async listFiles(path: string) { await this.assertReady(); return JSON.parse(await this.fs('list', { path })); }
  async writeFile(path: string, bytes: Uint8Array) { await this.assertReady(); await this.fs('write', { path, data: base64(bytes) }); }
  async exportSource(): Promise<Uint8Array> { await this.assertReady(); return unbase64(await this.fs('export', {})); }
  private async assertReady(): Promise<void> {
    if (!this.container().running || !await this.ctx.storage.get<boolean>('workspace-ready')) throw new Error('Workspace is not running');
  }
  async destroy(): Promise<void> {
    await this.exclusive(async () => {
      await this.container().destroy();
      await this.ctx.storage.delete('workspace-ready');
    });
  }
}

// No public shell or workspace endpoint. Call RPC only via an authenticated
// application binding after checking membership for the selected app.
export default { fetch() { return new Response('Not found', { status: 404 }); } };
