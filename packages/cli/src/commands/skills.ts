import fs from 'node:fs';
import path from 'node:path';
import { createLineAsker } from '../onboarding.js';
import { MEMORY_FILES, PRODUCT, userSkillsDir } from '@luci-dev/format';
import { detectProject, findProjectRoot, memoryDir, writeActiveTask } from '@luci-dev/brain';
import {
  GitHubClient,
  SkillDiscovery,
  SkillOrchestrator,
  SkillRegistry,
  applyLicense,
  approveDrafts,
  deselectSkills,
  describeTrust,
  explainMatch,
  installSkill,
  installedCategory,
  lintLibrary,
  listDrafts,
  loadProjectSkillsForTask,
  prepareSkill,
  prepareSkillUpdate,
  previewSkill,
  projectSkillRegistry,
  projectSkillSet,
  refreshLockEntry,
  rejectDrafts,
  resolveSkillLicense,
  selectSkills,
  shareSkillWithProject,
  trustLevel,
  updateSkillPreferences,
  writeCatalog,
  type PreferenceAction,
  type Skill,
  type SkillUpdate
} from '@luci-dev/skills';
import { isHelp, subcommandHelp, type CliContext, type Command } from '../context.js';

const cmd = (args: string) => `${PRODUCT.command} ${args}`;

export const SKILLS_HELP = `skills [category]     List the skill library (Luci's and your personal one)
  skills list [category]        List the skill library (Luci's and your personal one)
  skills search <query>         Find skills by keyword
  skills recommend <task>       Skills for a task, each with the reason
  skills use <task> [--project] [--budget <tokens>] [--full] [--inject]
                        Load the skills that closely match a task (nothing when nothing fits);
                        --project: only this project's skills; --full: print their instructions;
                        --inject: write the task and the skill files to open into .luci/local/active-task.md
  skills select <name...> [--reason <text>]   Use library skills in this project
  skills deselect <name...>     Stop using skills in this project
  skills selected               The skills this project uses
  skills add <github-link|folder|file> [--project] [--category <c>] [--name <n>] [--yes|--trust]
                        Add a skill to your personal library (or this project); converted to the
                        Luci Skill Standard. A GitHub link is fetched from GitHub (network).
  skills mine                   Your personal library
  skills share <name>           Copy a personal skill into this project for teammates
  skills lint [folder] [--levels]  Check skills against the standard and show ranking levels
  skills pin|unpin|block|unblock <name...>   Prefer or never suggest skills
  skills prefs                  Show pinned and blocked skills
  skills review [name] [--approve | --reject] [field...]   Review AI-drafted ranking fields
  skills licenses [--apply]     Check personal skills' licences at their source (network)
  skills index                  Rebuild the index of your personal library`;

const registryFor = () => new SkillRegistry({ user: true });

/** Options with a value: --reason "..." and the like. */
function takeOption(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  args.splice(i, value !== undefined && !value.startsWith('--') ? 2 : 1);
  return value !== undefined && !value.startsWith('--') ? value : undefined;
}
function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

const tags = (s: Skill, prefs: { pinned: string[]; blocked: string[] }) => {
  const t: string[] = [trustLevel(s)];
  if (s.overrides) t.push(`replaces the ${s.overrides} one`);
  if (prefs.pinned.includes(s.id)) t.push('pinned');
  if (prefs.blocked.includes(s.id)) t.push('blocked');
  return `[${t.join(' · ')}]`;
};
const short = (text: string, n = 90) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
};

/** A file name from someone's repository, safe to print: no control characters that could change what the terminal shows. */
const printable = (file: string) => file.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?');

const projectRootOf = (ctx: CliContext) => findProjectRoot(ctx.cwd).root;

function needProject(ctx: CliContext): boolean {
  if (fs.existsSync(memoryDir(projectRootOf(ctx)))) return true;
  ctx.err(`No ${PRODUCT.projectDir}/ here. Run \`${cmd('init')}\` first.`);
  return false;
}

async function list(args: string[], ctx: CliContext): Promise<number> {
  const registry = registryFor();
  const category = args[0];
  const skills = category ? await registry.getSkillsByCategory(category) : await registry.getAllSkills();
  if (!skills.length) {
    ctx.out(category ? `No skills in category "${category}". Categories: ${(await registry.getCategories()).join(', ')}` : 'No skills found.');
    return category ? 1 : 0;
  }
  const byCategory = new Map<string, Skill[]>();
  for (const s of skills) byCategory.set(s.category, [...(byCategory.get(s.category) ?? []), s]);
  ctx.out(`${skills.length} skill${skills.length === 1 ? '' : 's'}${category ? ` in ${category}` : ''}:`);
  for (const [cat, list] of [...byCategory].sort((a, b) => a[0].localeCompare(b[0]))) {
    ctx.out(`\n${cat}`);
    for (const s of list.sort((a, b) => a.id.localeCompare(b.id))) ctx.out(`  ${s.id.padEnd(28)} ${tags(s, registry.preferences)} ${short(s.description, 70)}`);
  }
  return 0;
}

async function search(args: string[], ctx: CliContext): Promise<number> {
  const query = args.join(' ').trim();
  if (!query) { ctx.err(`Usage: ${cmd('skills search <query>')}`); return 1; }
  const results = await new SkillDiscovery(registryFor()).search(query, { limit: 10, withScores: true });
  if (!results.length) { ctx.out(`No skills match "${query}".`); return 0; }
  ctx.out(`Skills for "${query}":`);
  for (const r of results) ctx.out(`  ${r.skill.id.padEnd(28)} [${trustLevel(r.skill)}] ${explainMatch(r)}`);
  return 0;
}

async function recommend(args: string[], ctx: CliContext): Promise<number> {
  const task = args.join(' ').trim();
  if (!task) { ctx.err(`Usage: ${cmd('skills recommend <task>')}`); return 1; }
  const info = fs.existsSync(path.join(ctx.cwd, 'package.json')) ? detectProject(ctx.cwd) : null;
  const recs = await new SkillOrchestrator(registryFor()).recommend(task, info ? { dependencies: info.dependencies, framework: info.framework } : {});
  const all = [...recs.primarySkills, ...recs.supportingSkills, ...recs.dependencies];
  if (!all.length) { ctx.out('No skill in the library closely matches this task, so none is recommended.'); return 0; }
  for (const s of all) ctx.out(`  ${s.id.padEnd(28)} [${s.trust}] ${s.reason}`);
  for (const e of recs.excluded) ctx.out(`  left out: ${e.id}: ${e.reason}`);
  for (const c of recs.conflicts) ctx.out(`  note: ${c.skills.join(' / ')}: ${c.resolution}`);
  return 0;
}

async function use(args: string[], ctx: CliContext): Promise<number> {
  const projectOnly = takeFlag(args, '--project');
  const full = takeFlag(args, '--full');
  const inject = takeFlag(args, '--inject');
  const budgetText = takeOption(args, '--budget');
  const task = args.join(' ').trim();
  if (!task) { ctx.err(`Usage: ${cmd('skills use <task> [--project] [--budget <tokens>] [--full]')}`); return 1; }
  const tokenBudget = budgetText ? Number(budgetText) : undefined;
  if (budgetText && (!Number.isFinite(tokenBudget) || (tokenBudget ?? 0) <= 0)) { ctx.err('--budget needs a positive number of tokens.'); return 1; }
  const registry = registryFor();
  const root = projectRootOf(ctx);
  const info = fs.existsSync(path.join(root, 'package.json')) ? detectProject(root) : (fs.existsSync(path.join(ctx.cwd, 'package.json')) ? detectProject(ctx.cwd) : null);
  const options = tokenBudget ? { tokenBudget } : {};
  const loaded = projectOnly
    ? (needProject(ctx) ? await loadProjectSkillsForTask(root, registry, task, { ...options, context: info ? { dependencies: info.dependencies, framework: info.framework } : undefined }) : null)
    : await new SkillOrchestrator(registry).loadSkillsForTask(task, info ? { dependencies: info.dependencies, framework: info.framework } : {}, { ...options, projectDir: root });
  if (!loaded) return 1;
  if (inject) {
    if (!needProject(ctx)) return 1;
    if (!loaded.skills.length) {
      ctx.out(`No skill closely matches this task, so ${PRODUCT.projectDir}/${MEMORY_FILES.activeTask} was left unchanged. Name skills directly: ${cmd('skills use "<skill-id> <skill-id>" --inject')}`);
      return 0;
    }
    // A small pointer (which skill files to open and why), not the skill text; --full also embeds it
    let content = new SkillOrchestrator(registry).formatTaskPointer(loaded, { projectDir: root, ...(info ? { projectInfo: info } : {}) });
    if (full) content += `\n## Full skill instructions (--full)\n\n${loaded.formattedInstructions.replace(/^# .*\n+/, '')}`;
    const { file, archived } = writeActiveTask(root, content);
    ctx.out(`Wrote the active task (~${Math.round(content.length / 4)} tokens) to ${file}`);
    if (archived) ctx.out(`The previous task was archived to ${archived}.`);
    for (const s of loaded.skills) ctx.out(`  ${s.id}: ${s.reason}`);
    ctx.out(`Agents read it while its Status is active. When the task is finished: ${cmd('task done')}`);
    return 0;
  }
  if (full) { ctx.out(loaded.formattedInstructions); return 0; }
  if (!loaded.skills.length) {
    ctx.out(`No skill${projectOnly ? ' in this project' : ' in the library'} closely matches this task, so none is loaded.`);
    return 0;
  }
  ctx.out(`Skills for: ${task}  (budget ${loaded.tokenBudget} tokens)`);
  for (const s of loaded.skills) {
    ctx.out(`  ${s.id}  [${s.trust}]  ${s.mode === 'full' ? `full, ~${s.fullTokens} tokens` : 'summary only (over budget)'}`);
    ctx.out(`    Why: ${s.reason}`);
    ctx.out(`    File: ${s.filePath ?? '(none)'}`);
    if (s.caution) ctx.out(`    Caution: can run commands and is not reviewed by ${PRODUCT.name}; check its commands before running them.`);
  }
  if (loaded.baseline) ctx.out(`  For every UI change: ${loaded.baseline.id} (${loaded.baseline.filePath ?? ''})`);
  for (const e of loaded.excludedSkills) ctx.out(`  left out: ${e.id}: ${e.reason}`);
  for (const c of loaded.conflictResolutions) ctx.out(`  note: ${c.skills.join(' / ')}: ${c.resolution}`);
  ctx.out(`\nPrint the instructions with: ${cmd(`skills use "${task}"${projectOnly ? ' --project' : ''} --full`)}`);
  return 0;
}

async function select(args: string[], ctx: CliContext): Promise<number> {
  if (!needProject(ctx)) return 1;
  const reason = takeOption(args, '--reason') ?? '';
  if (!args.length) { ctx.err(`Usage: ${cmd('skills select <name...> [--reason <text>]')}`); return 1; }
  const registry = registryFor();
  const root = projectRootOf(ctx);
  const res = await selectSkills(root, registry, args, reason);
  await writeCatalog(root, registry);
  if (res.added.length) ctx.out(`Selected for this project: ${res.added.join(', ')}`);
  if (res.already.length) ctx.out(`Already selected: ${res.already.join(', ')}`);
  if (res.unknown.length) ctx.err(`Not found: ${res.unknown.join(', ')} (search with: ${cmd('skills search "<keyword>"')})`);
  ctx.out(`Updated ${PRODUCT.projectDir}/${MEMORY_FILES.skillsLock} and ${MEMORY_FILES.skillCatalog}.`);
  return res.unknown.length ? 1 : 0;
}

async function deselect(args: string[], ctx: CliContext): Promise<number> {
  if (!needProject(ctx)) return 1;
  if (!args.length) { ctx.err(`Usage: ${cmd('skills deselect <name...>')}`); return 1; }
  const root = projectRootOf(ctx);
  const removed = deselectSkills(root, args);
  await writeCatalog(root, registryFor());
  ctx.out(removed.length ? `No longer used in this project: ${removed.join(', ')}` : 'None of those skills were selected.');
  return 0;
}

async function selected(_args: string[], ctx: CliContext): Promise<number> {
  if (!needProject(ctx)) return 1;
  const root = projectRootOf(ctx);
  const set = await projectSkillSet(root, registryFor());
  if (!set.selected.length && !set.own.length) { ctx.out(`No skills yet. Add some with: ${cmd('skills select <name>')} or ${cmd('packs')}`); return 0; }
  for (const s of set.selected) ctx.out(`  ${s.id.padEnd(28)} [${trustLevel(s)}${s.selection?.packs ? ` · pack ${s.selection.packs.join(', ')}` : ''}] ${s.selection?.reason ?? ''}`);
  for (const s of set.own) ctx.out(`  ${s.id.padEnd(28)} [project] ${short(s.description, 70)}`);
  for (const id of set.missing) ctx.err(`  ${id}: selected but not found on this machine`);
  return 0;
}

async function add(args: string[], ctx: CliContext): Promise<number> {
  const toProject = takeFlag(args, '--project');
  const yes = takeFlag(args, '--yes') || takeFlag(args, '--trust');
  const category = takeOption(args, '--category');
  const name = takeOption(args, '--name');
  const target = args[0];
  if (!target) { ctx.err(`Usage: ${cmd('skills add <github-link|folder|file> [--project] [--category <c>] [--name <n>] [--yes|--trust]')}`); return 1; }
  if (toProject && !needProject(ctx)) return 1;

  const isGitHub = /^https?:\/\/github\.com\//.test(target);
  if (isGitHub) ctx.out(`Fetching from GitHub (network): ${target}`);
  const local = isGitHub ? null : path.resolve(ctx.cwd, target);
  return addPrepared(local ?? target, isGitHub, { toProject, yes, category, name }, ctx);
}

async function addPrepared(
  source: string,
  isGitHub: boolean,
  opts: { toProject: boolean; yes: boolean; category: string | undefined; name: string | undefined },
  ctx: CliContext
): Promise<number> {
  const { toProject, yes, category, name } = opts;
  const projectRoot = projectRootOf(ctx);
  const prepared = await prepareSkill(source, isGitHub ? { github: new GitHubClient() } : {});
  const root = toProject ? path.join(memoryDir(projectRoot), MEMORY_FILES.skills) : userSkillsDir();
  const previewIn = (cat: string | undefined) => previewSkill(prepared, { root, flat: toProject, ...(cat ? { category: cat } : {}), ...(name ? { name } : {}) });
  let preview = previewIn(category);
  // The same link again: stay in the category it is in, even when a new description suggests another one
  const inCategory = prepared.source && !toProject && !category ? installedCategory(root, preview.name, prepared.source) : null;
  if (inCategory && inCategory !== preview.category) preview = previewIn(inCategory);

  ctx.out(`\n${preview.name} -> ${preview.dir}`);
  ctx.out(`  Category: ${preview.category} (${preview.categorySource})`);
  ctx.out(`  Licence:  ${String(preview.data['license'] ?? 'UNKNOWN')} (${prepared.license.evidence})`);
  ctx.out(`  Ranking level: ${preview.levelName}${preview.levelMissing.length ? ` (missing: ${preview.levelMissing.join(', ')})` : ''}`);
  ctx.out(`  Supporting files: ${preview.support.selected.length}${preview.split ? `; split into SKILL.md + ${preview.split.references.length} reference file(s)` : ''}`);
  for (const w of preview.warnings) ctx.out(`  ! ${w}`);

  // Added before from the same GitHub link: compare it with the installed copy, and replace that only after a yes
  let update: SkillUpdate | null = null;
  if (fs.existsSync(path.join(preview.dir, 'SKILL.md'))) {
    update = await prepareSkillUpdate(prepared, preview);
    if (!update) { ctx.err(`A skill named "${preview.name}" already exists at ${preview.dir}.`); return 1; }
  }
  const terminal: { asker?: ReturnType<typeof createLineAsker> } = {};
  const confirm = async (question: string) => {
    if (!ctx.isTTY) return false;
    const ask = ctx.ask ?? (terminal.asker ??= createLineAsker()).ask;
    return ['y', 'yes'].includes(String((await ask(question)) ?? '').trim().toLowerCase());
  };
  let added: { dir: string; copied: number };
  try {
    if (update) {
      if (!update.changes.length) { ctx.out('\nNothing changed.'); return 0; }
      const files = update.changes.map(c => `${printable(c.file)}${c.kind === 'changed' ? '' : ` (${c.kind})`}`).join(', ');
      const changed = `${preview.name} is already added. Changed since then: ${files}.`;
      if (yes || !ctx.isTTY) ctx.out(`\n${changed}`);
      if (!yes && !(await confirm(`\n${changed} Replace it? (y/N) `))) {
        ctx.out(ctx.isTTY ? 'Nothing changed.' : 'Nothing changed. To replace it, run again with --yes.');
        return ctx.isTTY ? 0 : 1;
      }
    }
    if ((preview.contract.permissions ?? []).includes('shell') && !yes
      && !(await confirm('\nThis skill can run commands on your computer. Add it anyway? (y/N) '))) {
      ctx.err(ctx.isTTY ? 'Not added.' : `Not added: this skill can run commands. Review it, then run again with --yes or --trust.`);
      return 1;
    }
    added = update ? update.apply() : await installSkill(prepared, preview);
  } finally {
    terminal.asker?.close();
    update?.dispose();
  }
  const { dir, copied } = added;
  ctx.out(`\nAdded ${preview.name} (${copied} supporting file${copied === 1 ? '' : 's'} copied) to ${toProject ? 'this project' : 'your personal library'}: ${dir}`);
  if (update && !toProject) {
    // The index notices changes by file size, and a new commit has the same size: rebuild it
    new SkillRegistry({ skillsDir: root, library: 'personal' }).writeIndex();
    const registry = registryFor();
    if (await refreshLockEntry(projectRoot, registry, preview.name)) await writeCatalog(projectRoot, registry);
  }
  if (toProject) await writeCatalog(projectRoot, registryFor());
  else ctx.out(`Use it in a project with: ${cmd(`skills select ${preview.name}`)}`);
  return 0;
}

async function mine(_args: string[], ctx: CliContext): Promise<number> {
  const registry = registryFor();
  const personal = (await registry.getAllSkills()).filter(s => s.library === 'personal');
  ctx.out(`Personal library: ${registry.personalDir}`);
  if (!personal.length) { ctx.out(`  (empty) Add skills with: ${cmd('skills add <github-link|folder|file>')}`); return 0; }
  for (const s of personal) ctx.out(`  ${s.id.padEnd(28)} ${tags(s, registry.preferences)} ${short(s.description, 70)}`);
  return 0;
}

async function share(args: string[], ctx: CliContext): Promise<number> {
  if (!needProject(ctx)) return 1;
  const id = args[0];
  if (!id) { ctx.err(`Usage: ${cmd('skills share <name>')}`); return 1; }
  const registry = registryFor();
  const skill = await registry.getSkill(id);
  if (!skill) { ctx.err(`Not found: ${id}`); return 1; }
  const projectRoot = projectRootOf(ctx);
  const { dir } = shareSkillWithProject(projectRoot, skill);
  await writeCatalog(projectRoot, registry);
  ctx.out(`Copied ${id} into this project: ${path.relative(ctx.cwd, dir)}. Commit it so teammates have it.`);
  return 0;
}

async function lint(args: string[], ctx: CliContext): Promise<number> {
  const levels = takeFlag(args, '--levels');
  const projectRoot = projectRootOf(ctx);
  const folder = args[0] ? path.resolve(ctx.cwd, args[0]) : (fs.existsSync(path.join(memoryDir(projectRoot), MEMORY_FILES.skills)) ? path.join(memoryDir(projectRoot), MEMORY_FILES.skills) : userSkillsDir());
  if (!fs.existsSync(folder)) { ctx.err(`Not found: ${folder}`); return 1; }
  const result = lintLibrary(folder);
  ctx.out(`Checked ${result.results.length} skill${result.results.length === 1 ? '' : 's'} in ${folder}`);
  for (const r of result.results) {
    if (!r.errors.length && !r.warnings.length && !levels) continue;
    ctx.out(`\n${r.name}${levels ? ` [${r.levelName}]` : ''}`);
    for (const e of r.errors) ctx.out(`  error: ${e}`);
    for (const w of r.warnings) ctx.out(`  warning: ${w}`);
    if (levels && r.missing?.length) ctx.out(`  next level needs: ${r.missing.join(', ')}`);
  }
  if (levels) ctx.out(`\nLevels: ${result.levels.map(l => `${l.name} ${l.count}`).join(', ')}`);
  ctx.out(`\n${result.errorCount} error${result.errorCount === 1 ? '' : 's'}, ${result.warningCount} warning${result.warningCount === 1 ? '' : 's'}.`);
  return result.errorCount ? 1 : 0;
}

async function preference(action: PreferenceAction, args: string[], ctx: CliContext): Promise<number> {
  if (!args.length) { ctx.err(`Usage: ${cmd(`skills ${action} <name...>`)}`); return 1; }
  const registry = registryFor();
  await registry.ensureLoaded();
  const unknown = args.filter(id => !registry.skills.has(id));
  const known = args.filter(id => registry.skills.has(id));
  if (unknown.length) ctx.err(`Not found: ${unknown.join(', ')}`);
  if (!known.length) return 1;
  const { changed } = updateSkillPreferences(action, known, registry.preferencesFile ?? undefined);
  const effect = {
    pin: `${PRODUCT.name} considers them first when they fit a task.`,
    unpin: 'They rank like any other skill again.',
    block: `${PRODUCT.name} will not suggest them. You can still use one by naming it: ${cmd('skills use "<skill-name>"')}`,
    unblock: `${PRODUCT.name} may suggest them again.`
  }[action];
  const done = { pin: 'Pinned', unpin: 'Unpinned', block: 'Blocked', unblock: 'Unblocked' }[action];
  if (changed.length) ctx.out(`${done}: ${changed.join(', ')}. ${effect}`);
  const same = known.filter(id => !changed.includes(id));
  if (same.length) ctx.out(`No change for: ${same.join(', ')}`);
  return unknown.length ? 1 : 0;
}

async function prefs(_args: string[], ctx: CliContext): Promise<number> {
  const registry = registryFor();
  await registry.ensureLoaded();
  const p = registry.preferences;
  ctx.out(`Skill preferences (${registry.preferencesFile}):`);
  if (p.invalid) ctx.err('  The file is not valid JSON; pins and blocks are ignored until it is fixed.');
  ctx.out(`  Pinned:  ${p.pinned.join(', ') || '(none)'}`);
  ctx.out(`  Blocked: ${p.blocked.join(', ') || '(none)'}`);
  return 0;
}

async function review(args: string[], ctx: CliContext): Promise<number> {
  const approve = takeFlag(args, '--approve');
  const reject = takeFlag(args, '--reject');
  const registry = registryFor();
  const root = projectRootOf(ctx);
  const projectSkills = fs.existsSync(memoryDir(root)) ? await projectSkillRegistry(root).getAllSkills() : [];
  const personalSkills = (await registry.getAllSkills()).filter(s => s.library !== 'official');
  const writableMap = new Map<string, Skill>();
  for (const s of personalSkills) writableMap.set(s.id, s);
  for (const s of projectSkills) writableMap.set(s.id, s);
  const writable = [...writableMap.values()];
  const [id, ...fields] = args;
  const targets = id ? writable.filter(s => s.id === id) : writable;
  if (id && !targets.length) {
    ctx.err(`No personal or project skill named "${id}" (Luci's own library is reviewed before release).`);
    return 1;
  }
  if (approve || reject) {
    if (!id) { ctx.err(`Name the skill: ${cmd('skills review <name> --approve [field...]')}`); return 1; }
    const skill = targets[0];
    if (!skill?.dir) return 1;
    const done = approve ? approveDrafts(skill.dir, fields.length ? fields : null) : rejectDrafts(skill.dir, fields.length ? fields : null);
    ctx.out(done.length ? `${approve ? 'Approved' : 'Rejected'} for ${skill.id}: ${done.join(', ')}` : `${skill.id} has no drafts${fields.length ? ` for ${fields.join(', ')}` : ''}.`);
    return 0;
  }
  let any = false;
  for (const s of targets) {
    const drafts = listDrafts(s.contract);
    if (!Object.keys(drafts).length) continue;
    any = true;
    ctx.out(`\n${s.id} (${describeTrust(s)})`);
    for (const [field, value] of Object.entries(drafts)) ctx.out(`  ${field}: ${JSON.stringify(value)}`);
    ctx.out(`  Approve: ${cmd(`skills review ${s.id} --approve`)}   Reject: ${cmd(`skills review ${s.id} --reject`)}`);
  }
  if (!any) ctx.out('No drafted fields waiting for review. Drafted fields are ignored for ranking until a person approves them.');
  return 0;
}

async function licenses(args: string[], ctx: CliContext): Promise<number> {
  const apply = takeFlag(args, '--apply');
  const registry = registryFor();
  const withSource = (await registry.getAllSkills()).filter(s => s.library === 'personal' && s.contract.source?.repo);
  if (!withSource.length) { ctx.out('No personal skills with a GitHub source to check.'); return 0; }
  ctx.out(`Checking ${withSource.length} licence${withSource.length === 1 ? '' : 's'} on GitHub (network)...`);
  const github = new GitHubClient();
  for (const s of withSource) {
    const source = s.contract.source!;
    const result = await resolveSkillLicense(github, { repo: source.repo!, ...(source.path ? { path: source.path } : {}) });
    ctx.out(`  ${s.id.padEnd(28)} ${result.spdx ?? 'UNKNOWN'} (${result.category}; ${result.evidence})`);
    if (apply && s.dir) applyLicense(s.dir, result);
  }
  if (!apply) ctx.out(`Record the results with: ${cmd('skills licenses --apply')}`);
  return 0;
}

async function index(_args: string[], ctx: CliContext): Promise<number> {
  const dir = userSkillsDir();
  if (!fs.existsSync(dir)) { ctx.out('Your personal library is empty; nothing to index.'); return 0; }
  const written = new SkillRegistry({ skillsDir: dir, library: 'personal' }).writeIndex();
  ctx.out(`Indexed ${written.skills.length} personal skill${written.skills.length === 1 ? '' : 's'} in ${dir}`);
  return 0;
}

const SUBCOMMANDS: Readonly<Record<string, (args: string[], ctx: CliContext) => Promise<number>>> = {
  list, search, recommend, use, select, deselect, selected, add, mine, share, lint, prefs, review, licenses, index,
  pin: (a, c) => preference('pin', a, c),
  unpin: (a, c) => preference('unpin', a, c),
  block: (a, c) => preference('block', a, c),
  unblock: (a, c) => preference('unblock', a, c)
};

export const skillsCommand: Command = async (args, ctx) => {
  if (isHelp(args)) {
    const sub = args.find(a => !a.startsWith('-'));
    ctx.out(`Usage: ${PRODUCT.command} ${subcommandHelp(SKILLS_HELP, 'skills', sub)}`);
    return 0;
  }
  const [sub, ...rest] = args;
  if (!sub) return list([], ctx);
  const handler = SUBCOMMANDS[sub];
  // `luci skills <category>` lists one category
  if (!handler) return list([sub], ctx);
  return handler([...rest], ctx);
};
