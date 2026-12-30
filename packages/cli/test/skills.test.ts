import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagnose, initProject } from '@luci-dev/brain';
import { readLock, writeSkillFolder } from '@luci-dev/skills';
import { run } from '../src/index.js';
import { skillsCommand } from '../src/commands/skills.js';
import { fakeGitHub, upstreamSkill } from '../../skills/test/helpers.js';
import { fakeContext, readMemory, tempDir, tempProject } from './helpers.js';

const project = async () => {
  const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop', dependencies: { react: '^18' }, devDependencies: { vite: '^5' } }) });
  await initProject(dir);
  return dir;
};
const luci = async (dir: string, ...args: string[]) => {
  const f = fakeContext(dir);
  const code = await run(args, f.ctx);
  return { code, out: f.text(), err: f.errors() };
};
/** A skill folder somewhere outside the project, to add from. */
const sourceSkill = (name: string, extra: { scripts?: boolean; description?: string } = {}) => {
  const dir = path.join(tempDir('luci-src-'), name);
  writeSkillFolder(dir, {
    data: { name, description: extra.description ?? `Write release notes in my team style for ${name}. Use when drafting release notes.`, license: 'MIT' },
    content: `# ${name}\n\nSteps.`,
    contract: { lss: 1 }
  });
  if (extra.scripts) {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'run.sh'), 'echo hi\n', 'utf8');
  }
  return dir;
};

describe('luci skills: find and load (S2, S4)', () => {
  it('lists the library by category and filters one category', async () => {
    const dir = await project();
    const all = await luci(dir, 'skills');
    expect(all.code).toBe(0);
    expect(all.out).toMatch(/\d+ skills:/);
    expect(all.out).toContain('design-systems');
    const one = await luci(dir, 'skills', 'design-systems');
    expect(one.out).toContain('build-design-system');
    expect(one.out).not.toContain('tdd ');
  });

  it('search explains each match', async () => {
    const r = await luci(await project(), 'skills', 'search', 'pricing page');
    expect(r.out).toContain('pricing-page');
    expect(r.out).toContain('Matched');
  });

  it('recommend gives a reason per skill, and nothing for an unrelated task', async () => {
    const dir = await project();
    expect((await luci(dir, 'skills', 'recommend', 'Design a SaaS pricing page')).out).toMatch(/pricing-page\s+\[official\] Matched/);
    expect((await luci(dir, 'skills', 'recommend', 'Flight control software for a drone')).out).toContain('none is recommended');
  });

  it('use lists the matching skills with files and reasons; --full prints the instructions', async () => {
    const dir = await project();
    const r = await luci(dir, 'skills', 'use', 'Design a SaaS pricing page');
    expect(r.out).toContain('pricing-page  [official]  full');
    expect(r.out).toContain('Why: Matched');
    expect(r.out).toContain('For every UI change: accessibility-baseline');
    const full = await luci(dir, 'skills', 'use', 'Design a SaaS pricing page', '--full');
    expect(full.out).toContain('# LUCI: ACTIVE SKILL CONTEXT');
    expect((await luci(dir, 'skills', 'use', 'Simulate orbital mechanics')).out).toContain('none is loaded');
    expect((await luci(dir, 'skills', 'use', 'x', '--budget', 'lots')).code).toBe(1);
  });

  it('use --project loads only the project\'s skills', async () => {
    const dir = await project();
    expect((await luci(dir, 'skills', 'use', 'Design a SaaS pricing page', '--project')).out).toContain('No skill in this project');
    await luci(dir, 'skills', 'select', 'pricing-page');
    expect((await luci(dir, 'skills', 'use', 'Design a SaaS pricing page', '--project')).out).toContain('pricing-page');
  });
});

describe('luci skills: manage (S5)', () => {
  it('select, selected and deselect keep the lockfile and catalog in step', async () => {
    const dir = await project();
    const sel = await luci(dir, 'skills', 'select', 'pricing-page', 'not-a-skill', '--reason', 'Plans page');
    expect(sel.code).toBe(1);
    expect(sel.out).toContain('Selected for this project: pricing-page');
    expect(sel.err).toContain('Not found: not-a-skill');
    expect(readLock(dir).skills[0]).toMatchObject({ id: 'pricing-page', reason: 'Plans page' });
    expect(readMemory(dir, 'project-skills.md')).toContain('(`pricing-page`)');
    expect((await luci(dir, 'skills', 'selected')).out).toMatch(/pricing-page\s+\[official\] Plans page/);
    expect((await luci(dir, 'skills', 'selected')).out).toContain('[project]');
    expect((await luci(dir, 'skills', 'deselect', 'pricing-page')).out).toContain('No longer used');
    expect(readMemory(dir, 'project-skills.md')).not.toContain('(`pricing-page`)');
  });

  it('project commands outside a project say to run init', async () => {
    const r = await luci(tempProject(), 'skills', 'select', 'tdd');
    expect(r.code).toBe(1);
    expect(r.err).toContain('luci init');
  });

  it('add puts a skill in the personal library; mine lists it; share copies it into the project', async () => {
    const dir = await project();
    const added = await luci(dir, 'skills', 'add', sourceSkill('team-notes'));
    expect(added.code, added.err).toBe(0);
    expect(added.out).toContain('to your personal library');
    expect(fs.existsSync(path.join(process.env['LUCI_HOME'] ?? '', 'skills', 'general', 'team-notes', 'luci.json'))).toBe(true);
    expect((await luci(dir, 'skills', 'mine')).out).toContain('team-notes');
    expect((await luci(dir, 'skills', 'add', sourceSkill('team-notes'))).code).toBe(1);

    const shared = await luci(dir, 'skills', 'share', 'team-notes');
    expect(shared.code).toBe(0);
    expect(fs.existsSync(path.join(dir, '.luci', 'skills', 'team-notes', 'SKILL.md'))).toBe(true);
    expect(readMemory(dir, 'project-skills.md')).toContain('(`team-notes`)');
  });

  it('add --project writes into .luci/skills', async () => {
    const dir = await project();
    expect((await luci(dir, 'skills', 'add', sourceSkill('house-style'), '--project')).code).toBe(0);
    expect(fs.existsSync(path.join(dir, '.luci', 'skills', 'house-style', 'SKILL.md'))).toBe(true);
  });

  it('a skill that can run commands needs an explicit yes or --trust or interactive confirmation (B-74)', async () => {
    const dir = await project();
    const src = sourceSkill('deployer', { scripts: true, description: 'Deploy with a script. Use when deploying.' });
    const refused = await luci(dir, 'skills', 'add', src);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('--yes');

    // --trust works
    const srcTrust = sourceSkill('deployer-trust', { scripts: true, description: 'Deploy with a script. Use when deploying.' });
    expect((await luci(dir, 'skills', 'add', srcTrust, '--trust')).code).toBe(0);

    // Interactive TTY prompt answering 'y'
    const srcInteractive = sourceSkill('deployer-prompt', { scripts: true, description: 'Deploy with a script. Use when deploying.' });
    const f = fakeContext(dir);
    const code = await skillsCommand(['add', srcInteractive], {
      ...f.ctx,
      isTTY: true,
      ask: async () => 'y\n'
    });
    expect(code).toBe(0);
    expect(f.text()).toContain('Added deployer-prompt');
  });

  it('lint checks the project skills and shows levels', async () => {
    const dir = await project();
    const r = await luci(dir, 'skills', 'lint', '--levels');
    expect(r.code).toBe(0);
    expect(r.out).toContain('Checked 5 skills');
    expect(r.out).toContain('Levels:');
  });

  it('pin, block and prefs', async () => {
    const dir = await project();
    expect((await luci(dir, 'skills', 'pin', 'tdd')).out).toContain('Pinned: tdd');
    expect((await luci(dir, 'skills', 'block', 'tdd')).out).toContain('Blocked: tdd');
    const prefs = (await luci(dir, 'skills', 'prefs')).out;
    expect(prefs).toContain('Blocked: tdd');
    expect(prefs).toContain('Pinned:  (none)');
    expect((await luci(dir, 'skills', 'pin', 'nope')).code).toBe(1);
    await luci(dir, 'skills', 'unblock', 'tdd');
  });
});

describe('luci skills: drafts and licences (S9, S10)', () => {
  it('review lists drafted fields and approves them', async () => {
    const dir = await project();
    const src = sourceSkill('drafted-notes');
    const contractFile = path.join(src, 'luci.json');
    fs.writeFileSync(contractFile, JSON.stringify({ lss: 1, keywords: ['changelog'], drafts: ['keywords'] }), 'utf8');
    await luci(dir, 'skills', 'add', src);
    const listed = await luci(dir, 'skills', 'review');
    expect(listed.out).toContain('drafted-notes');
    expect(listed.out).toContain('keywords: ["changelog"]');
    expect((await luci(dir, 'skills', 'review', 'drafted-notes', '--approve')).out).toContain('Approved for drafted-notes: keywords');
    expect((await luci(dir, 'skills', 'review')).out).toContain('No drafted fields');
    expect((await luci(dir, 'skills', 'review', 'pricing-page', '--approve')).code).toBe(1);
  });

  it('B-84: review lists drafted fields on project skills (.luci/skills/) and approves them', async () => {
    const dir = await project();
    const projSkillDir = path.join(dir, '.luci', 'skills', 'custom-project-skill');
    fs.mkdirSync(projSkillDir, { recursive: true });
    fs.writeFileSync(path.join(projSkillDir, 'SKILL.md'), '---\nname: custom-project-skill\ndescription: Custom project skill\n---\n# Instructions\n', 'utf8');
    fs.writeFileSync(path.join(projSkillDir, 'luci.json'), JSON.stringify({ lss: 1, keywords: ['project-tag'], drafts: ['keywords'] }), 'utf8');

    const listed = await luci(dir, 'skills', 'review');
    expect(listed.out).toContain('custom-project-skill');
    expect(listed.out).toContain('keywords: ["project-tag"]');

    const approved = await luci(dir, 'skills', 'review', 'custom-project-skill', '--approve');
    expect(approved.out).toContain('Approved for custom-project-skill: keywords');
  });

  it('licenses touches the network only when there is something to check', async () => {
    const r = await luci(await project(), 'skills', 'licenses');
    expect(r.out).toContain('No personal skills with a GitHub source');
  });
});

describe('luci packs (S8)', () => {
  it('show, add and remove', async () => {
    const dir = await project();
    const shown = (await luci(dir, 'packs')).out;
    expect(shown).toContain('[fits]  ui: UI basics');
    expect(shown).toContain('react-best-practices');
    expect((await luci(dir, 'packs', 'add', 'ui')).out).toContain('ui: added');
    expect((await luci(dir, 'packs')).out).toContain('[added] ui');
    expect(readMemory(dir, 'project-skills.md')).toContain('(`accessibility-baseline`)');
    expect((await luci(dir, 'packs', 'remove', 'ui')).out).toContain('ui: removed');
    expect((await luci(dir, 'packs', 'add', 'nope')).code).toBe(1);
  });

  it('B-83: packs works from a subdirectory and respects project goal', async () => {
    const dir = await project();
    const contextPath = path.join(dir, '.luci', 'context.md');
    fs.writeFileSync(contextPath, '# Context\n\n## Project Goal\nMarketing landing page for product launch\n', 'utf8');

    const subDir = path.join(dir, 'src');
    fs.mkdirSync(subDir, { recursive: true });

    const shown = (await luci(subDir, 'packs')).out;
    expect(shown).toContain('[fits]  marketing:');
    expect(shown).toContain('Why it fits:');
  });
});

describe('luci doctor and skills', () => {
  it('reports selected skills this machine lacks, with the fix', async () => {
    const dir = await project();
    await luci(dir, 'skills', 'select', 'tdd');
    fs.writeFileSync(path.join(dir, '.luci', 'skills.lock.json'), JSON.stringify({ lss: 1, skills: [...readLock(dir).skills, { id: 'gone-skill' }] }), 'utf8');
    const check = (await diagnose(dir)).checks.find(c => c.label === 'Skill selection');
    expect(check).toMatchObject({ status: 'warn', fix: expect.stringContaining('skills deselect') });
    expect(check?.detail).toContain('gone-skill');
  });

  it('a fresh project counts its starter skills', async () => {
    const result = await diagnose(await project());
    expect(result.checks.find(c => c.label === 'Skills')).toMatchObject({ status: 'ok', detail: '0 from the library, 5 project skills' });
    expect(result.project?.skills).toBe(5);
  });
});

describe('luci skills add from GitHub, at one commit', () => {
  afterEach(() => vi.unstubAllGlobals());
  const FIRST = 'a'.repeat(39) + '1';
  const SECOND = 'b'.repeat(39) + '2';
  const THIRD = 'c'.repeat(39) + '3';

  /** `name` is the skill's folder on GitHub: the personal library is shared by the tests in this file. */
  const setUp = async (name: string, commits: Record<string, Record<string, string>>) => {
    const inRepo = Object.fromEntries(Object.entries(commits).map(([sha, files]) => [sha, Object.fromEntries(Object.entries(files).map(([f, text]) => [`skills/${name}/${f}`, text]))]));
    const github = fakeGitHub('team/repo', inRepo, { main: FIRST });
    vi.stubGlobal('fetch', github.fetch);
    const dir = await project();
    const link = `https://github.com/team/repo/tree/main/skills/${name}`;
    const personal = path.join(process.env['LUCI_HOME']!, 'skills', 'general', name);
    /** Run `luci skills add` in a terminal with these answers. */
    const add = async (answers: string[], ...args: string[]) => {
      const f = fakeContext(dir, { isTTY: true, answers });
      const code = await run(['skills', 'add', link, ...args], f.ctx);
      return { code, out: f.text(), err: f.errors(), asked: f.asked };
    };
    return { github, dir, link, personal, add };
  };
  /** Every file under a folder, with its text and time, to prove nothing was written. */
  const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => path.join(e.parentPath, e.name))
    .sort()
    .map(f => [f, fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs]);
  const sourceOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'luci.json'), 'utf8')).source as { commit?: string };

  it('security 6: the lock file records the commit', async () => {
    const { github, dir, personal, add } = await setUp('locked-notes', {
      [FIRST]: { 'SKILL.md': upstreamSkill('One.') },
      [SECOND]: { 'SKILL.md': upstreamSkill('Two.') }
    });
    expect((await add([])).code).toBe(0);
    expect(sourceOf(personal).commit).toBe(FIRST);
    expect((await luci(dir, 'skills', 'select', 'locked-notes', 'pricing-page')).code).toBe(0);
    const entry = (id: string) => (JSON.parse(readMemory(dir, 'skills.lock.json')) as { skills: { id: string; from?: string; commit?: string }[] }).skills.find(s => s.id === id)!;
    expect(entry('locked-notes')).toMatchObject({ library: 'personal', from: 'https://github.com/team/repo', commit: FIRST });
    expect(entry('pricing-page')).not.toHaveProperty('commit');

    // Replaced with a newer one: the lock file names the commit the skill now has (both files keep their size)
    github.branches['main'] = SECOND;
    expect((await add(['y'])).code).toBe(0);
    expect(sourceOf(personal).commit).toBe(SECOND);
    expect(entry('locked-notes').commit).toBe(SECOND);
    expect((await luci(dir, 'skills', 'deselect', 'locked-notes')).code).toBe(0);
    expect((await luci(dir, 'skills', 'select', 'locked-notes')).code).toBe(0);
    expect(entry('locked-notes').commit).toBe(SECOND);
  });

  it('security 6: a changed skill shows its changes and writes nothing on No', async () => {
    const { github, dir, link, personal, add } = await setUp('team-steps', {
      [FIRST]: { 'SKILL.md': upstreamSkill('One.'), 'old.md': 'Old', 'same.md': 'Same' },
      [SECOND]: { 'SKILL.md': upstreamSkill('Two, longer.'), 'same.md': 'Same', 'scripts/run.sh': 'echo hi\n' },
      [THIRD]: { 'SKILL.md': upstreamSkill('Two, longer.'), 'same.md': 'Same', 'scripts/run.sh': 'echo hi\n' }
    });
    const home = process.env['LUCI_HOME']!;
    const CHANGES = 'team-steps is already added. Changed since then: SKILL.md, luci.json, old.md (removed), scripts/run.sh (new).';
    const QUESTION = `${CHANGES} Replace it? (y/N)`;
    const RUNS_COMMANDS = 'This skill can run commands on your computer';
    expect((await add([])).code).toBe(0);
    await luci(dir, 'skills', 'select', 'team-steps');

    // The same commit again: nothing to ask, nothing written
    let before = [snapshot(home), snapshot(dir)];
    const same = await add([]);
    expect(same).toMatchObject({ code: 0, asked: [] });
    expect(same.out).toContain('Nothing changed.');
    expect([snapshot(home), snapshot(dir)]).toEqual(before);

    github.branches['main'] = SECOND;
    // No, Enter, and no one to ask: the changes are shown and nothing is written
    for (const answer of ['n', '']) {
      const no = await add([answer]);
      expect(no.code).toBe(0);
      expect(no.asked).toHaveLength(1);
      expect(no.asked[0]).toContain(QUESTION);
      expect(no.out).toContain(RUNS_COMMANDS);
      expect(no.out).toContain('Nothing changed.');
      expect(no.out).not.toContain('run again with --yes');
      expect([snapshot(home), snapshot(dir)]).toEqual(before);
    }
    const piped = await luci(dir, 'skills', 'add', link);
    expect(piped.code).toBe(1);
    expect(piped.out).toContain(CHANGES);
    expect(piped.out).not.toContain('Replace it?');
    expect(piped.out).toContain('Nothing changed. To replace it, run again with --yes.');
    expect([snapshot(home), snapshot(dir)]).toEqual(before);
    // Yes to the change, no to the commands it can now run
    const noCommands = await add(['y', 'n']);
    expect(noCommands.asked[1]).toContain(RUNS_COMMANDS);
    expect(noCommands.code).toBe(1);
    expect([snapshot(home), snapshot(dir)]).toEqual(before);

    // Yes: exactly the new files, and the commit they came from
    const yes = await add(['y', 'y']);
    expect(yes.code, yes.err).toBe(0);
    expect(fs.readdirSync(personal).sort()).toEqual(['SKILL.md', 'luci.json', 'same.md', 'scripts']);
    expect(fs.readFileSync(path.join(personal, 'SKILL.md'), 'utf8')).toContain('Two, longer.');
    expect(sourceOf(personal).commit).toBe(SECOND);

    // A newer commit with the same files is not a change
    github.branches['main'] = THIRD;
    before = [snapshot(home), snapshot(dir)];
    expect((await add([])).out).toContain('Nothing changed.');
    expect([snapshot(home), snapshot(dir)]).toEqual(before);

    // The person's own files next to the skill's are listed too, and hidden ones are left alone
    fs.writeFileSync(path.join(personal, 'mine.md'), 'Mine', 'utf8');
    fs.writeFileSync(path.join(personal, '.keep'), '', 'utf8');
    expect((await add(['n'])).asked[0]).toContain('Changed since then: mine.md (removed). Replace it?');
    expect((await add([], '--yes')).code).toBe(0);
    expect(fs.existsSync(path.join(personal, 'mine.md'))).toBe(false);
    expect(fs.existsSync(path.join(personal, '.keep'))).toBe(true);
  });

  it('security 6: replacing a skill lists luci.json when the installed one says something else', async () => {
    const { github, personal, add } = await setUp('tuned-notes', {
      [FIRST]: { 'SKILL.md': upstreamSkill('One.') },
      [SECOND]: { 'SKILL.md': upstreamSkill('Two.') }
    });
    expect((await add([])).code).toBe(0);
    const file = path.join(personal, 'luci.json');
    const added = fs.readFileSync(file, 'utf8');

    // Only Luci's own record of the commit differs: not listed
    github.branches['main'] = SECOND;
    expect((await add(['n'])).asked[0]).toContain('Changed since then: SKILL.md. Replace it?');

    // A person's own edit, with nothing new upstream: nothing is replaced, so there is nothing to say
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(added), keywords: ['mine'] }), 'utf8');
    github.branches['main'] = FIRST;
    expect((await add([])).out).toContain('Nothing changed.');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).keywords).toEqual(['mine']);

    // The same edit when the skill would be replaced: it would be lost, so it is listed
    github.branches['main'] = SECOND;
    const no = await add(['n']);
    expect(no.asked[0]).toContain('tuned-notes is already added. Changed since then: SKILL.md, luci.json. Replace it? (y/N)');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).keywords).toEqual(['mine']);
    expect((await add(['y'])).code).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).keywords).not.toEqual(['mine']);
    expect(sourceOf(personal).commit).toBe(SECOND);
  });

  it('security 6: older skills without a commit, project skills and other sources', async () => {
    const { github, dir, personal, add } = await setUp('older-notes', {
      [FIRST]: { 'SKILL.md': upstreamSkill('One.') },
      [SECOND]: { 'SKILL.md': upstreamSkill('Two.'), 'extra.md': 'Extra' },
      // A file name can't change what the terminal shows (here: text that runs right to left)
      [THIRD]: { 'SKILL.md': upstreamSkill('Three.').replace('release notes in', 'PDF and docx notes in'), 'a\u202edm.b.md': 'Extra' }
    });
    // Added by an older Luci: no commit recorded
    expect((await add([])).code).toBe(0);
    const contractFile = path.join(personal, 'luci.json');
    const contract = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    delete contract.source.commit;
    fs.writeFileSync(contractFile, JSON.stringify(contract), 'utf8');
    expect((await luci(dir, 'skills', 'select', 'older-notes')).code).toBe(0);
    expect(readLock(dir).skills.find(s => s.id === 'older-notes')).not.toHaveProperty('commit');
    expect((await add([])).out).toContain('Nothing changed.');
    github.branches['main'] = SECOND;
    const updated = await add(['y']);
    expect(updated.asked[0]).toContain('older-notes is already added. Changed since then: SKILL.md, extra.md (new). Replace it? (y/N)');
    expect(updated.code).toBe(0);
    expect(sourceOf(personal).commit).toBe(SECOND);

    // In a project (--project): the same check
    github.branches['main'] = FIRST;
    const own = path.join(dir, '.luci', 'skills', 'older-notes');
    expect((await add([], '--project')).code).toBe(0);
    expect(sourceOf(own).commit).toBe(FIRST);
    github.branches['main'] = SECOND;
    expect((await add(['n'], '--project')).asked).toHaveLength(1);
    expect(sourceOf(own).commit).toBe(FIRST);
    expect((await add(['y'], '--project')).code).toBe(0);
    expect(fs.existsSync(path.join(own, 'extra.md'))).toBe(true);

    // A new description that suggests another category: still the same skill in the same place, not a second copy
    github.branches['main'] = THIRD;
    const moved = await add(['y']);
    expect(moved.asked[0]).toContain('older-notes is already added. Changed since then: SKILL.md, a?dm.b.md (new), extra.md (removed), luci.json. Replace it? (y/N)');
    expect(sourceOf(personal).commit).toBe(THIRD);
    expect(fs.existsSync(path.join(process.env['LUCI_HOME']!, 'skills', 'documents', 'older-notes'))).toBe(false);

    // A failed download is an error, never a "removed" file
    github.branches['main'] = FIRST;
    const fetch = github.fetch;
    vi.stubGlobal('fetch', async (url: string) => (url.endsWith('/extra.md') ? { ok: false, status: 500 } : fetch(url)));
    github.branches['main'] = SECOND;
    const failed = await add(['y'], '--project');
    expect(failed.code).not.toBe(0);
    expect(failed.asked).toEqual([]);
    expect(fs.existsSync(path.join(own, 'extra.md'))).toBe(true);
    vi.stubGlobal('fetch', fetch);

    // The same name from somewhere else is still refused
    const elsewhere = await luci(dir, 'skills', 'add', sourceSkill('older-notes'));
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.err).toContain('already exists');
  });
});
