import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * Thin GitHub client for the course organisation: App JWT, installation
 * tokens (optionally scoped to one repository), OAuth code exchange for
 * identity only, membership and repository administration. Ported from v1;
 * `apiRoot`/`oauthRoot` are injectable so tests can point at a fake server.
 */
export type GithubConfig = {
  org: string;
  appId: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  callbackUrl: string;
  repoPrefix: string;
  ownerEmails: Set<string>;
  reposPerStudent: number;
  apiRoot: string;
  oauthRoot: string;
};

export function readPrivateKey(env: NodeJS.ProcessEnv): string {
  if (env.GITHUB_APP_PRIVATE_KEY_PATH) {
    try { return fs.readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH, 'utf8').trim(); } catch { return ''; }
  }
  const raw = String(env.GITHUB_APP_PRIVATE_KEY ?? '').trim();
  if (!raw) return '';
  if (raw.includes('BEGIN')) return raw.replace(/\\n/g, '\n');
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8').trim();
    return decoded.includes('BEGIN') ? decoded : raw;
  } catch { return raw; }
}

export function loadGithubConfig(env: NodeJS.ProcessEnv = process.env): GithubConfig {
  return {
    org: String(env.GITHUB_ORG ?? '').trim(),
    appId: String(env.GITHUB_APP_ID ?? '').trim(),
    clientId: String(env.GITHUB_CLIENT_ID ?? '').trim(),
    clientSecret: String(env.GITHUB_CLIENT_SECRET ?? '').trim(),
    privateKey: readPrivateKey(env),
    callbackUrl: String(env.GITHUB_CALLBACK_URL ?? '').trim(),
    repoPrefix: String(env.GITHUB_REPO_PREFIX ?? 'coursedock').trim(),
    ownerEmails: new Set(String(env.GITHUB_OWNER_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
    reposPerStudent: Math.max(1, Number(env.GITHUB_REPOS_PER_STUDENT ?? 10) || 10),
    apiRoot: String(env.GITHUB_API_ROOT ?? 'https://api.github.com'),
    oauthRoot: String(env.GITHUB_OAUTH_ROOT ?? 'https://github.com/login/oauth'),
  };
}

export class GithubApiError extends Error {
  constructor(message: string, public status: number, public data: unknown) { super(message); }
}

export class GithubApi {
  private installationCache: any = null;
  private tokenCache: { token: string; expiresAt: number } | null = null;
  constructor(readonly config: GithubConfig) {}

  configuration() {
    const c = this.config;
    return {
      org: c.org,
      oauth: Boolean(c.org && c.clientId && c.clientSecret),
      installation: Boolean(c.org && c.appId && c.privateKey),
      callbackUrl: c.callbackUrl,
    };
  }

  private requireConfig(kind: 'oauth' | 'installation') {
    if (!this.configuration()[kind]) {
      const detail = kind === 'oauth' ? 'GITHUB_ORG, GITHUB_CLIENT_ID, and GITHUB_CLIENT_SECRET' : 'GITHUB_ORG, GITHUB_APP_ID, and the GitHub App private key';
      throw new Error(`GitHub ${kind} is not configured (${detail} required).`);
    }
  }

  appJwt(): string {
    this.requireConfig('installation');
    const now = Math.floor(Date.now() / 1000);
    const b64 = (v: string) => Buffer.from(v).toString('base64url');
    const input = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: this.config.appId }))}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(input), this.config.privateKey).toString('base64url');
    return `${input}.${signature}`;
  }

  async request<T = any>(path: string, opts: { method?: string; token?: string; body?: unknown } = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'CourseDock-Course-Bridge',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.config.apiRoot}${path}`, { method: opts.method ?? 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const message = typeof data === 'object' && data?.message ? data.message : `HTTP ${res.status}`;
      throw new GithubApiError(`GitHub API ${opts.method ?? 'GET'} ${path}: ${message}`, res.status, data);
    }
    return data as T;
  }

  async installation(): Promise<any> {
    this.requireConfig('installation');
    if (this.installationCache) return this.installationCache;
    const found = await this.request(`/orgs/${encodeURIComponent(this.config.org)}/installation`, { token: this.appJwt() });
    if (found.account?.login?.toLowerCase() !== this.config.org.toLowerCase()) {
      throw new Error(`GitHub App installation belongs to ${found.account?.login ?? 'another account'}, not ${this.config.org}.`);
    }
    this.installationCache = found;
    return found;
  }

  /** An installation token; scoped to the given repository ids when provided (then never cached). */
  async installationToken(repositoryIds?: number[]): Promise<string> {
    const now = Date.now();
    if (!repositoryIds?.length && this.tokenCache && this.tokenCache.expiresAt - 60_000 > now) return this.tokenCache.token;
    const found = await this.installation();
    const data = await this.request(`/app/installations/${found.id}/access_tokens`, { method: 'POST', token: this.appJwt(), body: repositoryIds?.length ? { repository_ids: repositoryIds } : {} });
    if (!repositoryIds?.length) this.tokenCache = { token: data.token, expiresAt: Date.parse(data.expires_at) };
    return data.token;
  }

  authorizationUrl(state: string, callbackUrl: string): string {
    this.requireConfig('oauth');
    const url = new URL(`${this.config.oauthRoot}/authorize`);
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('state', state);
    const redirect = this.config.callbackUrl || callbackUrl;
    if (redirect) url.searchParams.set('redirect_uri', redirect);
    return url.toString();
  }

  async exchangeCode(code: string, callbackUrl: string): Promise<string> {
    this.requireConfig('oauth');
    const res = await fetch(`${this.config.oauthRoot}/access_token`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'CourseDock-Course-Bridge' },
      body: JSON.stringify({ client_id: this.config.clientId, client_secret: this.config.clientSecret, code, redirect_uri: this.config.callbackUrl || callbackUrl }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || data.error || !data.access_token) throw new Error(`GitHub authorization failed: ${data.error_description ?? data.error ?? res.status}.`);
    return data.access_token;
  }

  currentUser(userToken: string) {
    return this.request<{ id: number; login: string; avatar_url?: string }>('/user', { token: userToken });
  }

  async membership(login: string, token?: string): Promise<{ state: string; role: string } | null> {
    const auth = token ?? (await this.installationToken());
    try {
      return await this.request(`/orgs/${encodeURIComponent(this.config.org)}/memberships/${encodeURIComponent(login)}`, { token: auth });
    } catch (err) {
      if (err instanceof GithubApiError && err.status === 404) return null;
      throw err;
    }
  }

  async setMembershipRole(login: string, role: 'admin' | 'member') {
    return this.request<{ state: string; role: string }>(`/orgs/${encodeURIComponent(this.config.org)}/memberships/${encodeURIComponent(login)}`, { method: 'PUT', token: await this.installationToken(), body: { role } });
  }

  /** Invite to the organisation, try to self-accept with the user token, and report the resulting state. */
  async enrollUser(input: { githubUserId: number; login: string; userToken?: string; organizationRole?: 'admin' | 'direct_member' }) {
    this.requireConfig('installation');
    const desiredRole = input.organizationRole === 'admin' ? 'admin' : 'direct_member';
    let state = await this.membership(input.login);
    if (!state) {
      try {
        await this.request(`/orgs/${encodeURIComponent(this.config.org)}/invitations`, { method: 'POST', token: await this.installationToken(), body: { invitee_id: input.githubUserId, role: desiredRole } });
      } catch (err) {
        // 422: already a member or already invited; the membership check below tells which.
        if (!(err instanceof GithubApiError && err.status === 422)) throw err;
      }
    }
    if (input.userToken) {
      try {
        await this.request(`/user/memberships/orgs/${encodeURIComponent(this.config.org)}`, { method: 'PATCH', token: input.userToken, body: { state: 'active' } });
      } catch (err) {
        if (!(err instanceof GithubApiError && [403, 404, 422].includes(err.status))) throw err;
      }
    }
    state = await this.membership(input.login);
    if (desiredRole === 'admin' && state?.state === 'active' && state.role !== 'admin') state = await this.setMembershipRole(input.login, 'admin');
    return { state: state?.state ?? 'pending', role: state?.role ?? null };
  }

  async createOrganizationRepository(input: { name: string; description?: string; isPrivate?: boolean }) {
    return this.request<any>(`/orgs/${encodeURIComponent(this.config.org)}/repos`, {
      method: 'POST', token: await this.installationToken(),
      body: { name: input.name, description: input.description ?? '', private: input.isPrivate ?? true, auto_init: true, has_issues: true, has_projects: true, has_wiki: false },
    });
  }

  async setCollaborator(repo: string, login: string, permission = 'push') {
    await this.request(`/repos/${encodeURIComponent(this.config.org)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}`, { method: 'PUT', token: await this.installationToken(), body: { permission } });
  }

  async removeCollaborator(repo: string, login: string) {
    await this.request(`/repos/${encodeURIComponent(this.config.org)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}`, { method: 'DELETE', token: await this.installationToken() });
  }

  /** Permanently deletes an organisation repository (App permission "Administration: write"). A missing repository counts as deleted. */
  async deleteRepository(repo: string) {
    try {
      await this.request(`/repos/${encodeURIComponent(this.config.org)}/${encodeURIComponent(repo)}`, { method: 'DELETE', token: await this.installationToken() });
    } catch (err) {
      if (err instanceof GithubApiError && err.status === 404) return;
      throw err;
    }
  }

  /** The open pull request for a branch, if one exists. */
  async findOpenPullRequest(repo: string, head: string, token?: string): Promise<{ number: number; html_url: string; title: string } | null> {
    const list = await this.request<any[]>(`/repos/${encodeURIComponent(this.config.org)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=1&head=${encodeURIComponent(`${this.config.org}:${head}`)}`, { token: token ?? (await this.installationToken()) });
    const pr = Array.isArray(list) ? list[0] : null;
    return pr ? { number: pr.number, html_url: pr.html_url, title: pr.title } : null;
  }

  /** Opens a pull request (App permission "Pull requests: write"); returns the existing one when the branch already has it. */
  async openPullRequest(repo: string, input: { title: string; body?: string; head: string; base: string }, token?: string): Promise<{ number: number; html_url: string; title: string; existing: boolean }> {
    const auth = token ?? (await this.installationToken());
    try {
      const pr = await this.request<any>(`/repos/${encodeURIComponent(this.config.org)}/${encodeURIComponent(repo)}/pulls`, { method: 'POST', token: auth, body: { title: input.title, body: input.body ?? '', head: input.head, base: input.base } });
      return { number: pr.number, html_url: pr.html_url, title: pr.title, existing: false };
    } catch (err) {
      if (err instanceof GithubApiError && err.status === 422) {
        const existing = await this.findOpenPullRequest(repo, input.head, auth);
        if (existing) return { ...existing, existing: true };
      }
      throw err;
    }
  }
}
