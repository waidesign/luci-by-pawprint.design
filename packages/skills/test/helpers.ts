import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { stringifyFrontmatter } from '@luci-dev/format';
import { writeSkillFolder } from '@luci-dev/skills';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A throwaway folder, removed after each test. */
export function tempDir(prefix = 'luci-skills-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** A small library: one LSS skill (pricing-page) and one legacy single-file skill. */
export function makeLibrary(): string {
  const root = tempDir('luci-lib-');
  const dir = path.join(root, 'ui-ux', 'pricing-page');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), stringifyFrontmatter({
    name: 'pricing-page',
    description: 'Design SaaS pricing pages with plan comparison and billing toggles.',
    license: 'MIT',
    metadata: { 'luci-title': 'Pricing Page', 'luci-category': 'ui-ux', 'luci-tags': 'pricing, plans' }
  }, '# Pricing\n\nInstructions.'), 'utf8');
  fs.writeFileSync(path.join(dir, 'luci.json'), JSON.stringify({ lss: 1, keywords: ['subscription'], frameworks: ['react'] }), 'utf8');
  fs.writeFileSync(path.join(root, 'ui-ux', 'old-skill.md'), '---\nid: "old-skill"\nname: "Old Skill"\ndescription: "A legacy skill file."\n---\nBody', 'utf8');
  return root;
}

/** Write one LSS skill folder into `root/<category>/<name>`. */
export function addSkill(root: string, category: string, name: string, description: string, contract: Record<string, unknown> = { lss: 1 }, body = `# ${name}\n\nInstructions for ${name}.`): string {
  const dir = path.join(root, category, name);
  writeSkillFolder(dir, { data: { name, description, license: 'MIT', metadata: { 'luci-category': category } }, content: body, contract });
  return dir;
}

/**
 * GitHub with mocked responses (never the network): files per commit, and branches that can move.
 * `afterTree` runs once a file list was read, so a test can move a branch in the middle of an add.
 */
export function fakeGitHub(repo: string, commits: Record<string, Record<string, string>>, branches: Record<string, string>) {
  const urls: string[] = [];
  const state: { urls: string[]; branches: Record<string, string>; afterTree: (() => void) | null } = { urls, branches: { ...branches }, afterTree: null };
  const resolve = (ref: string) => state.branches[ref] ?? Object.keys(commits).find(sha => ref.length >= 7 && sha.startsWith(ref)) ?? null;
  const answer = (status: number, body: unknown = null) => ({
    ok: status === 200,
    status,
    json: async () => body,
    text: async () => String(body),
    arrayBuffer: async () => new Uint8Array(Buffer.from(String(body))).buffer
  });
  const fetch = async (url: string) => {
    urls.push(url);
    const api = `https://api.github.com/repos/${repo}/`;
    const raw = `https://raw.githubusercontent.com/${repo}/`;
    if (url.startsWith(`${api}commits/`)) {
      const sha = resolve(url.slice(`${api}commits/`.length));
      return sha ? answer(200, { sha }) : answer(422, { message: 'No commit found' });
    }
    if (url.startsWith(`${api}git/trees/`)) {
      const sha = resolve(url.slice(`${api}git/trees/`.length).replace(/\?.*$/, ''));
      if (!sha) return answer(404);
      const tree = Object.entries(commits[sha]!).map(([p, text]) => ({ type: 'blob', path: p, size: Buffer.byteLength(text) }));
      const result = answer(200, { sha, tree });
      state.afterTree?.();
      return result;
    }
    if (url.startsWith(raw)) {
      const [ref = '', ...rest] = url.slice(raw.length).split('/');
      const sha = resolve(ref);
      const text = sha ? commits[sha]?.[rest.map(decodeURIComponent).join('/')] : undefined;
      return text === undefined ? answer(404) : answer(200, text);
    }
    return answer(404);
  };
  return Object.assign(state, { fetch });
}

/** A skill file as an author would write it on GitHub. */
export const upstreamSkill = (body: string, extra = '') =>
  `---\nname: notes\ndescription: Write release notes in the team style. Use when drafting release notes.\nlicense: MIT\n${extra}---\n${body}\n`;
