/**
 * Minimal GitHub access for `luci skills add <github-link>` and `luci skills licenses`,
 * the only commands that use the network, and only when the user runs them.
 * Uses the public API (60 requests/hour without a token); set GITHUB_TOKEN for more.
 */
import { PRODUCT } from '@luci-dev/format';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';

type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** A link's branch that is really a commit: 7 to 40 hex digits. */
const COMMIT = /^[0-9a-f]{7,40}$/i;
const FULL_COMMIT = /^[0-9a-f]{40}$/i;

export interface RepoTree {
  /** The branch, tag or commit the link named, or the default branch. */
  branch: string;
  /** The commit it pointed to when the files were listed: every file is read at this commit. */
  commit: string;
  blobs: { path: string; size: number }[];
}

export class GitHubClient {
  private readonly fetchImpl: FetchLike;
  private readonly token: string | null;
  private readonly trees = new Map<string, RepoTree | null>();
  private readonly repoLicenses = new Map<string, { spdx: string | null; name: string | null; url: string; text: string } | null>();

  constructor(options: { fetch?: FetchLike; token?: string | null } = {}) {
    this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.token = options.token ?? process.env['GITHUB_TOKEN'] ?? null;
  }

  private headers(): Record<string, string> {
    // A generic client name: no user or project details leave the machine
    const h: Record<string, string> = { 'User-Agent': `${PRODUCT.command}-skills`, Accept: 'application/vnd.github+json' };
    if (this.token) h['Authorization'] = `Bearer ${this.token}`;
    return h;
  }

  /** The commit a branch, tag or commit names right now, or null. */
  private async commit(repo: string, ref: string): Promise<string | null> {
    const res = await this.fetchImpl(`${API}/repos/${repo}/commits/${ref}`, { headers: this.headers() });
    if (res.status === 403 || res.status === 429) throw new Error('GitHub API rate limit reached. Set GITHUB_TOKEN and try again.');
    if (!res.ok) return null;
    const { sha } = (await res.json()) as { sha?: unknown };
    if (typeof sha !== 'string' || !FULL_COMMIT.test(sha)) return null;
    // A link that names a whole commit gets that commit or nothing
    return FULL_COMMIT.test(ref) && sha !== ref.toLowerCase() ? null : sha;
  }

  /** Every file in a repo at the commit its branch points to, or null. Cached per repo and branch. */
  async tree(repo: string, branch?: string | null): Promise<RepoTree | null> {
    const key = `${repo}@${branch ?? 'default'}`;
    if (this.trees.has(key)) return this.trees.get(key) ?? null;
    let result: RepoTree | null = null;
    // A link that names a commit means exactly that commit: never another branch instead
    const branches = !branch ? ['main', 'master'] : COMMIT.test(branch) ? [branch] : [branch, 'main', 'master'];
    for (const b of branches) {
      try {
        const commit = await this.commit(repo, b);
        if (!commit) continue;
        const res = await this.fetchImpl(`${API}/repos/${repo}/git/trees/${commit}?recursive=1`, { headers: this.headers() });
        if (res.status === 403 || res.status === 429) throw new Error('GitHub API rate limit reached. Set GITHUB_TOKEN and try again.');
        if (!res.ok) continue;
        const data = (await res.json()) as { tree?: { type: string; path: string; size?: number }[] };
        result = { branch: b, commit, blobs: (data.tree ?? []).filter(i => i.type === 'blob').map(i => ({ path: i.path, size: i.size ?? 0 })) };
        break;
      } catch (err) {
        if (err instanceof Error && err.message.includes('rate limit')) throw err;
      }
    }
    this.trees.set(key, result);
    return result;
  }

  /** File text at a commit (or branch), or bytes with { binary: true }, or null. */
  async raw(repo: string, ref: string, filePath: string): Promise<string | null>;
  async raw(repo: string, ref: string, filePath: string, options: { binary: true }): Promise<Buffer | null>;
  async raw(repo: string, ref: string, filePath: string, options: { binary?: boolean } = {}): Promise<string | Buffer | null> {
    try {
      const res = await this.fetchImpl(`${RAW}/${repo}/${ref}/${filePath.split('/').map(encodeURIComponent).join('/')}`);
      if (!res.ok) return null;
      return options.binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
    } catch {
      return null;
    }
  }

  /** The repository licence as GitHub detects it, or null. Cached per repo. */
  async repoLicense(repo: string): Promise<{ spdx: string | null; name: string | null; url: string; text: string } | null> {
    if (this.repoLicenses.has(repo)) return this.repoLicenses.get(repo) ?? null;
    let result: { spdx: string | null; name: string | null; url: string; text: string } | null = null;
    try {
      const res = await this.fetchImpl(`${API}/repos/${repo}/license`, { headers: this.headers() });
      if (res.status === 403 || res.status === 429) throw new Error('GitHub API rate limit reached. Set GITHUB_TOKEN and try again.');
      if (res.ok) {
        const data = (await res.json()) as { content?: string; license?: { spdx_id?: string; name?: string }; html_url: string };
        const text = data.content ? Buffer.from(data.content, 'base64').toString('utf8') : '';
        result = { spdx: data.license?.spdx_id ?? null, name: data.license?.name ?? null, url: data.html_url, text };
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('rate limit')) throw err;
    }
    this.repoLicenses.set(repo, result);
    return result;
  }
}

/** Parse a GitHub link to a skill: repo root, a folder (tree/...), or a SKILL.md (blob/...). */
export function parseGitHubUrl(url: string): { repo: string; branch: string | null; path: string } | null {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)(?:\/(tree|blob)\/([^/]+)(?:\/(.*))?)?\/?$/.exec(String(url).trim());
  if (!m?.[1] || !m[2]) return null;
  let p = (m[5] ?? '').replace(/\/$/, '');
  if (p.endsWith('SKILL.md')) p = p.slice(0, -'SKILL.md'.length).replace(/\/$/, '');
  return { repo: `${m[1]}/${m[2].replace(/\.git$/, '')}`, branch: m[4] ?? null, path: p };
}
