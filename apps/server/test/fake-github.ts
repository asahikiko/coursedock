import http from 'node:http';
import fs_ from 'node:fs';
import path_ from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

/**
 * Minimal GitHub API + OAuth stand-in covering what the connector calls. With
 * `reposDir`, created repositories are real bare repositories served over smart
 * HTTP (`git http-backend`) at /git/<name>.git, so the connector's checkouts
 * and pushes work without github.com.
 */
function serveGit(req: http.IncomingMessage, res: http.ServerResponse, reposDir: string) {
  const url = new URL(req.url ?? '/', 'http://fake');
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    GIT_PROJECT_ROOT: reposDir, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'fake', REMOTE_ADDR: '127.0.0.1',
    PATH_INFO: url.pathname.replace(/^\/git/, ''), QUERY_STRING: url.search.replace(/^\?/, ''), REQUEST_METHOD: req.method ?? 'GET',
    CONTENT_TYPE: String(req.headers['content-type'] ?? ''), HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
  };
  const cgi = spawn('git', ['http-backend'], { env });
  req.pipe(cgi.stdin);
  let head = Buffer.alloc(0);
  let headersDone = false;
  cgi.stdout.on('data', (chunk: Buffer) => {
    if (headersDone) return void res.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) return;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head.subarray(0, end).toString().split('\r\n')) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const k = line.slice(0, i).trim(); const v = line.slice(i + 1).trim();
      if (k.toLowerCase() === 'status') status = Number(v.split(' ')[0]) || 200; else headers[k] = v;
    }
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
    headersDone = true;
  });
  cgi.on('close', () => { if (!headersDone) res.writeHead(500); res.end(); });
}

export function startFakeGithub(opts: { org: string; port?: number; reposDir?: string } = { org: 'test-org' }) {
  const calls: Array<{ method: string; path: string; body: any; auth: string | undefined }> = [];
  const members = new Map<string, { state: string; role: string }>();
  const pulls = new Map<string, Array<{ number: number; html_url: string; title: string; head: string }>>();
  const server = http.createServer((req, res) => {
    if (opts.reposDir && (req.url ?? '').startsWith('/git/')) return serveGit(req, res, opts.reposDir);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const path = req.url ?? '';
      const method = req.method ?? 'GET';
      calls.push({ method, path, body, auth: req.headers.authorization });
      const json = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (path === '/access_token' && method === 'POST') return json(200, body?.code === 'good' ? { access_token: 'user-token' } : { error: 'bad_verification_code' });
      if (path === '/user') return json(200, { id: 4242, login: 'octo', avatar_url: 'https://example/avatar.png' });
      if (path === `/orgs/${opts.org}/installation`) return json(200, { id: 77, account: { login: opts.org } });
      if (path === '/app/installations/77/access_tokens') return json(201, { token: `inst-${body?.repository_ids?.join('-') ?? 'all'}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      const m = path.match(new RegExp(`^/orgs/${opts.org}/memberships/([^/]+)$`));
      if (m) {
        const login = decodeURIComponent(m[1]!);
        if (method === 'PUT') { members.set(login, { state: 'active', role: body?.role === 'admin' ? 'admin' : 'member' }); return json(200, members.get(login)); }
        return members.has(login) ? json(200, members.get(login)) : json(404, { message: 'Not Found' });
      }
      if (path === `/orgs/${opts.org}/invitations` && method === 'POST') { members.set('octo', { state: 'pending', role: 'direct_member' }); return json(201, {}); }
      if (path === `/user/memberships/orgs/${opts.org}` && method === 'PATCH') { members.set('octo', { state: 'active', role: 'member' }); return json(200, members.get('octo')); }
      if (path === `/orgs/${opts.org}/repos` && method === 'POST') {
        if (body?.name === 'coursedock-octo-taken') return json(422, { message: 'name already exists' });
        let cloneUrl = `https://github.com/${opts.org}/${body.name}.git`;
        if (opts.reposDir) {
          const bare = path_.join(opts.reposDir, `${body.name}.git`);
          if (!fs_.existsSync(bare)) {
            const seed = `${bare}.seed`;
            execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
            execFileSync('git', ['-C', bare, 'config', 'http.receivepack', 'true']);
            execFileSync('git', ['clone', '-q', bare, seed], { stdio: 'ignore' });
            fs_.writeFileSync(path_.join(seed, 'README.md'), `# ${body.name}\n\n${body.description ?? ''}\n`);
            execFileSync('git', ['-C', seed, 'add', '.']);
            execFileSync('git', ['-C', seed, '-c', 'user.name=fake', '-c', 'user.email=fake@example', 'commit', '-qm', 'Initial commit']);
            execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'HEAD:main']);
            fs_.rmSync(seed, { recursive: true, force: true });
          }
          cloneUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/git/${body.name}.git`;
        }
        return json(201, { id: 9000 + calls.length, owner: { login: opts.org }, name: body.name, full_name: `${opts.org}/${body.name}`, html_url: `https://github.com/${opts.org}/${body.name}`, clone_url: cloneUrl, visibility: 'private', default_branch: 'main' });
      }
      if (/\/collaborators\//.test(path)) return json(204, {});
      // A commit exists unless its SHA starts with eight f's, the stand-in for a typo.
      const commit = new RegExp(`^/repos/${opts.org}/([^/]+)/commits/([a-f0-9]{40})$`).exec(path);
      if (commit) return commit[2]!.startsWith('ffffffff') ? json(404, { message: 'No commit found for SHA' }) : json(200, { sha: commit[2], commit: { message: 'ok' } });
      const repo = new RegExp(`^/repos/${opts.org}/([^/?]+)(/[^?]*)?(\\?.*)?$`).exec(path);
      if (repo && method === 'DELETE' && !repo[2]) {
        // A name containing "protected" stands in for an App without the Administration permission.
        return repo[1]!.includes('protected') ? json(403, { message: 'Resource not accessible by integration' }) : json(204, {});
      }
      if (repo && repo[2] === '/pulls') {
        const list = pulls.get(repo[1]!) ?? [];
        if (method === 'POST') {
          if (list.some((p) => p.head === body?.head)) return json(422, { message: 'Validation Failed', errors: [{ message: `A pull request already exists for ${opts.org}:${body.head}.` }] });
          if (body?.title === 'nothing to merge') return json(422, { message: 'Validation Failed', errors: [{ message: `No commits between ${body.base} and ${body.head}` }] });
          const pr = { number: list.length + 1, html_url: `https://github.com/${opts.org}/${repo[1]}/pull/${list.length + 1}`, title: String(body?.title ?? ''), head: String(body?.head ?? '') };
          list.push(pr); pulls.set(repo[1]!, list);
          return json(201, pr);
        }
        const head = new URL(path, 'http://fake').searchParams.get('head');
        return json(200, list.filter((p) => !head || `${opts.org}:${p.head}` === head));
      }
      json(404, { message: `fake github: ${method} ${path}` });
    });
  });
  return new Promise<{ port: number; calls: typeof calls; members: typeof members; close: () => Promise<void> }>((resolve) => {
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve({ port: (server.address() as { port: number }).port, calls, members, close: () => new Promise((r) => server.close(() => r())) }));
  });
}

// Standalone for the dev stack: tsx test/fake-github.ts <port> [reposDir]
if (process.argv[1]?.endsWith('fake-github.ts')) {
  const port = Number(process.argv[2] ?? 3299);
  const reposDir = process.argv[3];
  if (reposDir) fs_.mkdirSync(reposDir, { recursive: true });
  void startFakeGithub({ org: 'test-org', port, reposDir }).then(({ port: p }) => console.log(`fake github listening on http://127.0.0.1:${p}${reposDir ? ` (repositories in ${reposDir})` : ''}`));
}
