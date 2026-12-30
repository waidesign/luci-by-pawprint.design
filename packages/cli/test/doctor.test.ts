import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { diagnose, initProject, installAgentHooks, installedAgentHooks, readBlinkConfig, readOnSpecConfig, renderGateShim, writeBlinkConfig, writeOnSpecConfig, type Check } from '@luci-dev/brain';
import { run } from '../src/index.js';
import { fakeContext, tempDir, tempProject } from './helpers.js';

const setUp = async () => {
  const dir = tempProject();
  await initProject(dir);
  return dir;
};
const find = (checks: readonly Check[], label: string) => checks.find(c => c.label === label);
const write = (dir: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text, 'utf8');
};

describe('luci doctor', () => {
  it('passes on a freshly set-up project and shows the context agents get', async () => {
    const dir = await setUp();
    const f = fakeContext(dir);
    expect(await run(['doctor'], f.ctx)).toBe(0);
    const text = f.text();
    expect(text).toContain('[ok]   Node.js');
    expect(text).toContain('[ok]   CLAUDE.md: Luci section up to date');
    expect(text).toContain('[ok]   .cursorrules: Luci section up to date');
    expect(text).toContain('[info] Agent hooks: none');
    expect(text).toContain('[warn] Project goal: not written yet');
    expect(text).toContain('Context agents get');
    expect(text).toContain('No problems, 1 warning.');
  });

  it('outside a project it fails and says to run init', async () => {
    const f = fakeContext(tempProject());
    expect(await run(['doctor'], f.ctx)).toBe(1);
    expect(f.text()).toContain('[fail] Project memory');
    expect(f.text()).toContain('Fix: `luci init` here sets the project up.');
  });

  it('--json returns the checks and the summary', async () => {
    const dir = await setUp();
    const f = fakeContext(dir);
    expect(await run(['doctor', '--json'], f.ctx)).toBe(0);
    const json = JSON.parse(f.text()) as { ok: boolean; project: { name: string } };
    expect(json.ok).toBe(true);
    expect(json.project.name).toBe('demo');
  });
});

describe('every problem has a fix', () => {
  it('brain.json that does not parse', async () => {
    const dir = await setUp();
    write(dir, '.luci/brain.json', '{ broken');
    const check = find((await diagnose(dir)).checks, 'brain.json');
    expect(check).toMatchObject({ status: 'fail', fix: expect.stringContaining('luci init') });
  });

  it('missing local/.gitignore, so private notes could be committed', async () => {
    const dir = await setUp();
    fs.rmSync(path.join(dir, '.luci', 'local', '.gitignore'));
    const result = await diagnose(dir);
    expect(result.ok).toBe(false);
    expect(find(result.checks, 'Private notes')).toMatchObject({ status: 'fail', fix: expect.stringContaining('luci init') });
  });

  it('a missing memory file', async () => {
    const dir = await setUp();
    fs.rmSync(path.join(dir, '.luci', 'playbook.md'));
    expect(find((await diagnose(dir)).checks, 'Memory files')).toMatchObject({ status: 'warn', detail: expect.stringContaining('.luci/playbook.md') });
  });

  it('an agent file without the Luci section, and one out of date', async () => {
    const dir = await setUp();
    write(dir, 'CLAUDE.md', '# Only my notes\n');
    const cursor = path.join(dir, '.cursorrules');
    fs.writeFileSync(cursor, fs.readFileSync(cursor, 'utf8').replace('- Framework: node', '- Framework: old'), 'utf8');
    const checks = (await diagnose(dir)).checks;
    expect(find(checks, 'CLAUDE.md')).toMatchObject({ status: 'fail', detail: 'no Luci section' });
    expect(find(checks, '.cursorrules')).toMatchObject({ status: 'warn', detail: 'Luci section is out of date', fix: expect.stringContaining('luci update') });
  });

  it('a decision record or proposal that does not follow the template', async () => {
    const dir = await setUp();
    write(dir, '.luci/decisions/2026-11-12-bad.md', '# Bad\n\nno fields\n');
    write(dir, '.luci/memory/proposed/2026-11-12-half.md', '# Half\n\n- What happened: something\n');
    const checks = (await diagnose(dir)).checks;
    expect(checks.find(c => c.label === 'Decision record')).toMatchObject({ status: 'warn', detail: expect.stringContaining('2026-11-12-bad.md') });
    expect(checks.find(c => c.label === 'Proposed memory' && c.status === 'warn')?.detail).toContain('2026-11-12-half.md');
    expect(checks.find(c => c.label === 'Proposed memory' && c.status === 'info')?.detail).toContain('1 waiting for review');
  });

  it('a finished active task that agents would ignore', async () => {
    const dir = await setUp();
    write(dir, '.luci/local/active-task.md', '# Task\n\n- **Task**: Ship it\n- **Status**: done (2026-11-12)\n');
    expect(find((await diagnose(dir)).checks, 'Active task')).toMatchObject({ status: 'warn', detail: expect.stringContaining('"done"') });
  });

  it('a written goal and an active task show in the summary', async () => {
    const dir = await setUp();
    const context = path.join(dir, '.luci', 'context.md');
    fs.writeFileSync(context, fs.readFileSync(context, 'utf8').replace(/_Not written yet: one or two sentences[^\n]*/, 'A booking API.'), 'utf8');
    write(dir, '.luci/local/active-task.md', '- **Task**: Add refunds\n- **Status**: active\n- **Started**: 2026-11-12\n');
    const result = await diagnose(dir);
    expect(find(result.checks, 'Project goal')).toBeUndefined();
    expect(result.project).toMatchObject({ goal: 'A booking API.', activeTask: { task: 'Add refunds', status: 'active' } });
  });

  it('install: old Node, missing package files, no Global Brain yet', async () => {
    const dir = await setUp();
    const { checks } = await diagnose(dir, {
      nodeVersion: 'v16.20.0',
      templatesDir: tempDir(),
      defaultsDir: path.join(tempDir(), 'missing'),
      globalBrainDir: path.join(tempDir(), 'not-yet')
    });
    expect(find(checks, 'Node.js')).toMatchObject({ status: 'fail', fix: expect.stringContaining('18') });
    expect(find(checks, 'Luci files')).toMatchObject({ status: 'fail', fix: 'Reinstall Luci.' });
    expect(find(checks, 'Global Brain')).toMatchObject({ status: 'warn', fix: expect.stringContaining('luci init') });
  });

  it('a rule in .luci/rules.md that contradicts the Global Brain (B12, v0.3.5)', async () => {
    const dir = await setUp();
    const globalBrain = tempDir();
    fs.writeFileSync(path.join(globalBrain, 'coding-preferences.md'), '# Coding\n\n- Always use semicolons.\n', 'utf8');
    fs.appendFileSync(path.join(dir, '.luci', 'rules.md'), '- Never use semicolons.\n', 'utf8');

    const { checks } = await diagnose(dir, { globalBrainDir: globalBrain });
    const conflict = find(checks, 'Rule conflict');
    expect(conflict).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('Precedence: .luci/rules.md wins over Global Brain (~/.luci/brain).'),
      fix: expect.stringContaining('.luci/rules.md')
    });
    expect(conflict?.detail).toContain('.luci/rules.md:');
    expect(conflict?.detail).toContain('~/.luci/brain/coding-preferences.md:3');
  });

  it('every warn and fail names a fix', async () => {
    const dir = await setUp();
    fs.rmSync(path.join(dir, '.luci', 'local', '.gitignore'));
    write(dir, 'CLAUDE.md', 'x\n');
    for (const c of (await diagnose(dir, { nodeVersion: 'v16.0.0' })).checks) {
      if (c.status === 'warn' || c.status === 'fail') expect(c.fix, c.label).toBeTruthy();
    }
  });

  it('warns when the dev toolbar loader is missing, when luci serve is not running on its port, and when luci is not on PATH (and includes them in --json)', async () => {
    const dir = tempProject({
      'package.json': JSON.stringify({ name: 'web-app' }),
      'index.html': '<!doctype html><html><body><div id="root"></div></body></html>'
    });
    await initProject(dir);

    // 1. Supported root file exists without loader, and luci not on PATH
    const noLoader = fakeContext(dir, { pathEnv: '', platform: 'win32' });
    expect(await run(['doctor'], noLoader.ctx)).toBe(0);
    expect(noLoader.text()).toContain('[warn] Dev toolbar: Dev toolbar not added.');
    expect(noLoader.text()).toContain('Fix: luci toolbar');
    expect(noLoader.text()).toContain('[warn] PATH');
    expect(noLoader.text()).toContain('Install once for short commands: npm install -g @luci-dev/cli');
    expect(noLoader.text()).toContain('In PowerShell, if `luci` is blocked, use `luci.cmd`.');

    // 2. Add the toolbar loader on an unused port: warns that luci serve is not running on that port
    await run(['toolbar', '--port', '4599'], fakeContext(dir).ctx);
    const noServe = fakeContext(dir, { pathEnv: '', platform: 'darwin' });
    expect(await run(['doctor'], noServe.ctx)).toBe(0);
    expect(noServe.text()).toContain("[warn] luci serve: luci serve isn't running on port 4599.");
    expect(noServe.text()).toContain('Fix: run luci serve --port 4599 in this project.');

    // 3. Also included in doctor --json
    const jsonRun = fakeContext(dir, { pathEnv: '', platform: 'darwin' });
    expect(await run(['doctor', '--json'], jsonRun.ctx)).toBe(0);
    const parsed = JSON.parse(jsonRun.text()) as { ok: boolean; checks: Check[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'warn', label: 'PATH', fix: 'Install once for short commands: npm install -g @luci-dev/cli' }),
      expect.objectContaining({ status: 'warn', label: 'luci serve', detail: "luci serve isn't running on port 4599.", fix: 'run luci serve --port 4599 in this project.' })
    ]));
  });

  it('B-79: doctor verifies /health returns ok:true and project matches; warns if 404 or wrong project', async () => {
    const dirA = await setUp();
    const dirB = await setUp();
    write(dirA, 'index.html', '<!doctype html><html><body><script src="http://127.0.0.1:4588/toolbar.js"></script></body></html>');

    // 1. HTTP server on 4588 returning 404
    const http = await import('node:http');
    const dummyServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end('Not Found');
    });
    await new Promise<void>(resolve => dummyServer.listen(4588, '127.0.0.1', () => resolve()));
    try {
      const res404 = await diagnose(dirA);
      const check404 = find(res404.checks, 'luci serve');
      expect(check404).toMatchObject({
        status: 'warn',
        detail: "luci serve isn't running on port 4588.",
        fix: 'run luci serve --port 4588 in this project.'
      });
    } finally {
      await new Promise(resolve => dummyServer.close(resolve));
    }

    // 2. HTTP server on 4588 returning health for dirB (wrong project)
    const wrongServer = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, project: dirB }));
    });
    await new Promise<void>(resolve => wrongServer.listen(4588, '127.0.0.1', () => resolve()));
    try {
      const resWrong = await diagnose(dirA);
      const checkWrong = find(resWrong.checks, 'luci serve');
      expect(checkWrong).toMatchObject({
        status: 'warn',
        detail: expect.stringContaining(`another project is running on port 4588 (${dirB})`),
        fix: 'run luci serve --port 4588 in this project.'
      });
    } finally {
      await new Promise(resolve => wrongServer.close(resolve));
    }
  });

  it('reports installed agent hooks on one line and removes only Luci hooks via --remove-hooks', async () => {
    const dir = await setUp();
    write(dir, '.claude/settings.json', JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo keep-claude' }] }] }
    }, null, 2));
    write(dir, '.cursor/hooks.json', JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: 'echo keep-cursor' }] }
    }, null, 2));

    installAgentHooks(dir, ['claude', 'cursor']);
    writeOnSpecConfig(dir, { blockDone: true });
    expect(installedAgentHooks(dir)).toEqual(['claude', 'cursor']);

    const doc = fakeContext(dir);
    expect(await run(['doctor'], doc.ctx)).toBe(0);
    const hookLines = doc.out.filter(line => line.includes('Agent hooks:'));
    expect(hookLines).toHaveLength(1);
    expect(hookLines[0]).toContain('[ok]   Agent hooks: Claude Code, Cursor');
    expect(hookLines[0]).not.toContain('claude, cursor');
    expect(hookLines[0]).toContain('luci doctor --remove-hooks');

    // Non-TTY without --yes lists hooks, changes nothing, and prints hint
    const remNoYes = fakeContext(dir, { isTTY: false });
    expect(await run(['doctor', '--remove-hooks'], remNoYes.ctx)).toBe(1);
    expect(remNoYes.text()).toContain('.claude/settings.json');
    expect(remNoYes.text()).toContain('.cursor/hooks.json');
    expect(remNoYes.text()).toContain('Run again with --yes to remove them.');
    expect(installedAgentHooks(dir)).toEqual(['claude', 'cursor']);
    expect(readOnSpecConfig(dir).blockDone).toBe(true);

    // TTY prompt shows files + hook list and defaults to No on Enter / 'n'
    const remTtyNo = fakeContext(dir, { isTTY: true, answers: [''] });
    expect(await run(['doctor', '--remove-hooks'], remTtyNo.ctx)).toBe(0);
    expect(remTtyNo.asked[0]).toBe("This removes Luci's hooks from: .claude/settings.json, .cursor/hooks.json (Claude Code Stop, Cursor stop). Other hooks stay. Remove? [y/N] ");
    expect(remTtyNo.text()).toContain('Nothing changed.');
    expect(installedAgentHooks(dir)).toEqual(['claude', 'cursor']);

    // TTY with 'y' removes only Luci's hooks (reinstall after? No, remove here, then test --yes below)
    const remTtyYes = fakeContext(dir, { isTTY: true, answers: ['y'] });
    expect(await run(['doctor', '--remove-hooks'], remTtyYes.ctx)).toBe(0);
    expect(remTtyYes.asked[0]).toBe("This removes Luci's hooks from: .claude/settings.json, .cursor/hooks.json (Claude Code Stop, Cursor stop). Other hooks stay. Remove? [y/N] ");
    expect(remTtyYes.text()).toContain('.claude/settings.json');
    expect(remTtyYes.text()).toContain('.cursor/hooks.json');
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);

    // Reinstall and verify --yes removes non-interactively
    installAgentHooks(dir, ['claude', 'cursor']);
    writeOnSpecConfig(dir, { blockDone: true });
    const remYes = fakeContext(dir, { isTTY: false });
    expect(await run(['doctor', '--remove-hooks', '--yes'], remYes.ctx)).toBe(0);
    expect(remYes.text()).toContain('.claude/settings.json');
    expect(remYes.text()).toContain('.cursor/hooks.json');
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);

    // If gate is explicitly on in brain.json while no hooks are installed, doctor warns
    writeOnSpecConfig(dir, { blockDone: true });
    const orphanDoc = fakeContext(dir);
    expect(await run(['doctor'], orphanDoc.ctx)).toBe(0);
    expect(orphanDoc.text()).toContain('[warn] Agent hooks: Gate is on, but no agent hooks are installed.');
    expect(orphanDoc.text()).toContain('Fix: Run `luci spec gate --install`');

    const claudeAfter = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeAfter.permissions).toEqual({ allow: ['Read'] });
    expect(claudeAfter.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'echo keep-claude' }] }]);
    const cursorAfter = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
    expect(cursorAfter.version).toBe(1);
    expect(cursorAfter.hooks.stop).toEqual([{ command: 'echo keep-cursor' }]);

    // Unparseable hook file triggers a warn in doctor and is left untouched by --remove-hooks
    const rawCommented = '{\n  // comment\n  "permissions": {}\n}\n';
    write(dir, '.claude/settings.json', rawCommented);
    const warnDoc = fakeContext(dir);
    expect(await run(['doctor'], warnDoc.ctx)).toBe(0);
    expect(warnDoc.text()).toContain("[warn] Agent hooks: couldn't read .claude/settings.json");

    const badRem = fakeContext(dir);
    expect(await run(['doctor', '--remove-hooks'], badRem.ctx)).toBe(1);
    expect(badRem.errors()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(rawCommented);

    // Unparseable file with a hand-added hook gives manual removal instructions and keeps gate On
    const manualCommented = '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/hooks/on-spec-gate.mjs --agent claude" }] }] }\n}\n';
    write(dir, '.claude/settings.json', manualCommented);
    writeOnSpecConfig(dir, { blockDone: true });
    const manualRem = fakeContext(dir);
    expect(await run(['doctor', '--remove-hooks'], manualRem.ctx)).toBe(1);
    expect(manualRem.errors()).toContain("Luci can't edit .claude/settings.json. Remove Luci's hook from it by hand: the entry that runs on-spec-gate.mjs.");
    expect(manualRem.errors()).not.toContain('add Luci\'s hook by hand');
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(manualCommented);
    expect(readOnSpecConfig(dir).blockDone).toBe(true);
  });

  it('detects old .luci/local/ hooks, migrates only with consent, never overwrites malformed files, and warns if git ignores .luci/hooks/', async () => {
    const dir = await setUp();
    write(dir, '.luci/local/on-spec-gate.mjs', '// old shim\n');
    write(dir, '.claude/settings.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .luci/local/on-spec-gate.mjs --agent claude', timeout: 15 }] }] }
    }, null, 2));
    const cursorMalformed = '{\n  // malformed\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/local/on-spec-gate.mjs --agent cursor" }] }\n}\n';
    write(dir, '.cursor/hooks.json', cursorMalformed);

    // Non-TTY doctor warns and does not change anything
    const nonTty = fakeContext(dir, { isTTY: false });
    expect(await run(['doctor'], nonTty.ctx)).toBe(0);
    expect(nonTty.text()).toContain('[warn] Agent hooks: old hook location. Run luci init to move them.');
    expect(nonTty.asked).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);

    // TTY doctor with 'n' declines and leaves files untouched
    const decline = fakeContext(dir, { isTTY: true, answers: ['n'] });
    expect(await run(['doctor'], decline.ctx)).toBe(0);
    expect(decline.asked[0]).toContain("Move Luci's hooks to .luci/hooks/? This changes: .claude/settings.json.");
    expect(decline.asked[0]).not.toContain('.cursor/hooks.json');
    expect(decline.text()).not.toContain("Moved Luci's hooks to .luci/hooks/.");

    // TTY doctor with 'y' moves writable Claude Code hook, leaves malformed Cursor untouched, keeps old shim while Cursor references it
    const consent = fakeContext(dir, { isTTY: true, answers: ['y'] });
    expect(await run(['doctor'], consent.ctx)).toBe(0);
    expect(consent.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorMalformed);
    expect(fs.existsSync(path.join(dir, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeCfg.hooks.Stop[0].hooks[0].command).toBe('node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude');

    // Fix Cursor to writable old path -> consent moves Cursor and removes stale .luci/local/on-spec-gate.mjs
    write(dir, '.cursor/hooks.json', JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: 'node .luci/local/on-spec-gate.mjs --agent cursor', loop_limit: 2 }] }
    }, null, 2));
    const consent2 = fakeContext(dir, { isTTY: true, answers: ['y'] });
    expect(await run(['doctor'], consent2.ctx)).toBe(0);
    expect(consent2.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fs.existsSync(path.join(dir, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(false);

    // Git ignoring .luci/hooks/ produces warning
    execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
    write(dir, '.gitignore', '.luci/hooks/\n');
    const ignoredDoc = fakeContext(dir);
    expect(await run(['doctor'], ignoredDoc.ctx)).toBe(0);
    expect(ignoredDoc.text()).toContain("[warn] Git ignores .luci/hooks/, so other copies won't run Luci's hooks. Stop ignoring it, or run luci doctor --remove-hooks.");
  });

  it('reports hand-added and mixed agent hooks cleanly on the ok line', async () => {
    const dir = await setUp();
    // All hand-added (commented file with Luci hook)
    write(dir, '.claude/settings.json', '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node \\"${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs\\" --agent claude" }] }] }\n}\n');
    const allManualDoc = fakeContext(dir);
    expect(await run(['doctor'], allManualDoc.ctx)).toBe(0);
    expect(allManualDoc.text()).toContain('[ok]   Agent hooks: Claude Code (added by hand)');
    expect(allManualDoc.text()).not.toContain('luci doctor --remove-hooks');

    // Mixed: Claude Code added by Luci (valid JSON), Codex added by hand (commented JSON)
    write(dir, '.claude/settings.json', '{}');
    installAgentHooks(dir, ['claude']);
    write(dir, '.codex/hooks.json', '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/hooks/on-spec-gate.mjs --agent codex" }] }] }\n}\n');
    const mixedDoc = fakeContext(dir);
    expect(await run(['doctor'], mixedDoc.ctx)).toBe(0);
    expect(mixedDoc.text()).toContain('[ok]   Agent hooks: Claude Code (added by Luci), Codex (added by hand)');
  });

  it('checks git ignore for an app subfolder inside a parent repo (with spaces) and stays quiet outside git', async () => {
    const outer = tempDir('luci-mono-doc ');
    const appDir = path.join(outer, 'apps', 'my app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'web-app' }), 'utf8');
    await initProject(appDir);
    installAgentHooks(appDir, ['claude']);

    // Outside any git repo -> no warning, no error
    const noGit = fakeContext(appDir);
    expect(await run(['doctor'], noGit.ctx)).toBe(0);
    expect(noGit.text()).not.toContain('Git ignores .luci/hooks/');
    expect(noGit.errors()).toBe('');

    // Top-level git init without ignore line -> no warning
    execFileSync('git', ['init'], { cwd: outer, stdio: 'pipe' });
    const notIgnored = fakeContext(appDir);
    expect(await run(['doctor'], notIgnored.ctx)).toBe(0);
    expect(notIgnored.text()).not.toContain('Git ignores .luci/hooks/');

    // Top-level .gitignore ignores .luci/hooks/ -> warning shown
    fs.writeFileSync(path.join(outer, '.gitignore'), '**/.luci/hooks/\n', 'utf8');
    const ignored = fakeContext(appDir);
    expect(await run(['doctor'], ignored.ctx)).toBe(0);
    expect(ignored.text()).toContain("[warn] Git ignores .luci/hooks/, so other copies won't run Luci's hooks. Stop ignoring it, or run luci doctor --remove-hooks.");
  });

  it('shows the by-hand line for old hooks in uneditable files, skips the move prompt when none are editable, and handles mixed migration', async () => {
    // 1. Only uneditable commented .codex/hooks.json with old-location hook
    const dirManualOnly = await setUp();
    write(dirManualOnly, '.luci/local/on-spec-gate.mjs', '// old shim\n');
    const codexCommented = '{\n  // user comment\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/local/on-spec-gate.mjs --agent codex" }] }] }\n}\n';
    write(dirManualOnly, '.codex/hooks.json', codexCommented);

    // diagnose alone stays read-only and writes nothing
    const diagResult = await diagnose(dirManualOnly);
    expect(diagResult.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: 'warn',
        label: 'Agent hooks',
        detail: "old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand."
      })
    ]));
    expect(fs.existsSync(path.join(dirManualOnly, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(false);
    expect(fs.readFileSync(path.join(dirManualOnly, '.codex', 'hooks.json'), 'utf8')).toBe(codexCommented);

    const manualDoc = fakeContext(dirManualOnly, { isTTY: true, answers: ['y'] });
    expect(await run(['doctor'], manualDoc.ctx)).toBe(0);
    expect(manualDoc.text()).toContain("[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.");
    expect(manualDoc.text()).not.toContain('Run luci init to move them.');
    expect(manualDoc.text()).not.toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(manualDoc.text()).not.toContain("Couldn't read .codex/hooks.json");
    expect(manualDoc.errors()).toBe('');
    expect(manualDoc.asked).toEqual([]);
    expect(manualDoc.text()).not.toContain('\u2014');
    expect(fs.readFileSync(path.join(dirManualOnly, '.codex', 'hooks.json'), 'utf8')).toBe(codexCommented);
    expect(fs.existsSync(path.join(dirManualOnly, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(dirManualOnly, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);

    // Existing .luci/hooks/on-spec-gate.mjs is left as it is, and non-TTY doctor also writes missing shim
    const existingShim = '// existing shim\n';
    write(dirManualOnly, '.luci/hooks/on-spec-gate.mjs', existingShim);
    expect(await run(['doctor'], fakeContext(dirManualOnly, { isTTY: false }).ctx)).toBe(0);
    expect(fs.readFileSync(path.join(dirManualOnly, '.luci', 'hooks', 'on-spec-gate.mjs'), 'utf8')).toBe(existingShim);
    expect(fs.readFileSync(path.join(dirManualOnly, '.codex', 'hooks.json'), 'utf8')).toBe(codexCommented);

    // Both commented .codex/hooks.json and commented .cursor/hooks.json give two by-hand lines, each exactly once, and write the shim
    const dirTwoManual = await setUp();
    write(dirTwoManual, '.luci/local/on-spec-gate.mjs', '// old shim\n');
    const cursorCommented = '{\n  // user comment\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/local/on-spec-gate.mjs --agent cursor" }] }\n}\n';
    write(dirTwoManual, '.codex/hooks.json', codexCommented);
    write(dirTwoManual, '.cursor/hooks.json', cursorCommented);
    const twoDoc = fakeContext(dirTwoManual, { isTTY: false });
    expect(await run(['doctor'], twoDoc.ctx)).toBe(0);
    const codexLine = "[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.";
    const cursorLine = "[warn] Agent hooks: old hook location in .cursor/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.";
    const countOccurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;
    expect(countOccurrences(twoDoc.text(), codexLine)).toBe(1);
    expect(countOccurrences(twoDoc.text(), cursorLine)).toBe(1);
    expect(fs.existsSync(path.join(dirTwoManual, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.readFileSync(path.join(dirTwoManual, '.codex', 'hooks.json'), 'utf8')).toBe(codexCommented);
    expect(fs.readFileSync(path.join(dirTwoManual, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorCommented);

    // 2. Mixed: editable .claude/settings.json + commented .codex/hooks.json
    const dirMixed = await setUp();
    write(dirMixed, '.luci/local/on-spec-gate.mjs', '// old shim\n');
    write(dirMixed, '.claude/settings.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .luci/local/on-spec-gate.mjs --agent claude', timeout: 15 }] }] }
    }, null, 2));
    write(dirMixed, '.codex/hooks.json', codexCommented);

    const mixedDoc = fakeContext(dirMixed, { isTTY: true, answers: ['y'] });
    expect(await run(['doctor'], mixedDoc.ctx)).toBe(0);
    expect(mixedDoc.asked).toEqual(["\nMove Luci's hooks to .luci/hooks/? This changes: .claude/settings.json. [Y/n] "]);
    expect(mixedDoc.asked[0]).not.toContain('.codex/hooks.json');
    expect(mixedDoc.text()).toContain('[warn] Agent hooks: old hook location. Run luci init to move them.');
    expect(mixedDoc.text()).toContain("[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.");
    expect(mixedDoc.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(mixedDoc.text()).not.toContain("Couldn't read .codex/hooks.json");
    expect(mixedDoc.errors()).toBe('');
    expect(mixedDoc.text()).not.toContain('\u2014');
    expect(fs.readFileSync(path.join(dirMixed, '.codex', 'hooks.json'), 'utf8')).toBe(codexCommented);
    expect(fs.existsSync(path.join(dirMixed, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);
    const claudeUpdated = JSON.parse(fs.readFileSync(path.join(dirMixed, '.claude', 'settings.json'), 'utf8'));
    expect(claudeUpdated.hooks.Stop[0].hooks[0].command).toBe('node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude');

    // 3. Editable only: old script is removed after the move
    const dirEditable = await setUp();
    write(dirEditable, '.luci/local/on-spec-gate.mjs', '// old shim\n');
    write(dirEditable, '.claude/settings.json', JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .luci/local/on-spec-gate.mjs --agent claude', timeout: 15 }] }] }
    }, null, 2));
    const editableDoc = fakeContext(dirEditable, { isTTY: true, answers: ['y'] });
    expect(await run(['doctor'], editableDoc.ctx)).toBe(0);
    expect(editableDoc.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(editableDoc.text()).not.toContain('\u2014');
    expect(fs.existsSync(path.join(dirEditable, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(false);
  });

  it('security 3: init and doctor refresh an old gate script, and leave a hand-written one', async () => {
    const shim = '.luci/hooks/on-spec-gate.mjs';
    const line = "Updated Luci's hook script: .luci/hooks/on-spec-gate.mjs.";
    const current = renderGateShim();
    const old = [
      '#!/usr/bin/env node\n// Generated by Luci. Runs `luci spec gate` across macOS, Linux, and Windows.\nconsole.log("old");\n',
      // Luci 0.8.0 and earlier
      '#!/usr/bin/env node\n// Generated by Luci (git-ignored). Runs `luci spec gate` across macOS, Linux, and Windows.\nconsole.log("old");\n'
    ];
    const handWritten = '#!/usr/bin/env node\n// My own script. Not Generated by Luci.\nprocess.exit(0);\n';
    const settings = '{\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/hooks/on-spec-gate.mjs --agent claude" }] }] }\n}\n';
    const commands: { name: string; args: string[]; options?: { isTTY: boolean; answers: string[] } }[] = [
      { name: 'doctor', args: ['doctor'] },
      { name: 'init', args: ['init', '--yes'] },
      { name: 'guided setup', args: ['init', '-i'], options: { isTTY: true, answers: ['', 'n', '', 'n', 'n', 'n'] } }
    ];
    const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
    const count = (text: string) => text.split(line).length - 1;

    for (const { name, args, options } of commands) {
      for (const text of old) {
        const dir = await setUp();
        write(dir, shim, text);
        write(dir, '.claude/settings.json', settings);
        const f = fakeContext(dir, options);
        expect(await run(args, f.ctx), name).toBe(0);
        expect(read(dir, shim), name).toBe(current);
        expect(count(f.text()), name).toBe(1);
        expect(read(dir, '.claude/settings.json'), name).toBe(settings);

        // Up to date: nothing to say. Windows line endings from Git are not a difference
        for (const same of [current, current.replace(/\n/g, '\r\n')]) {
          write(dir, shim, same);
          const again = fakeContext(dir, options);
          expect(await run(args, again.ctx), name).toBe(0);
          expect(read(dir, shim), name).toBe(same);
          expect(count(again.text()), name).toBe(0);
        }
      }

      const own = await setUp();
      write(own, shim, handWritten);
      const f = fakeContext(own, options);
      expect(await run(args, f.ctx), name).toBe(0);
      expect(read(own, shim), name).toBe(handWritten);
      expect(count(f.text()), name).toBe(0);

      // No script yet: none is added
      const none = await setUp();
      expect(await run(args, fakeContext(none, options).ctx), name).toBe(0);
      expect(fs.existsSync(path.join(none, shim)), name).toBe(false);
    }

    // Turning the hooks on leaves a hand-written script too, and refreshes an old one
    for (const [args, options] of [[['init', '--yes', '--hooks'], undefined], [['init', '-i'], { isTTY: true, answers: ['', '', 'n', '', 'y', 'n'] }]] as const) {
      const own = await setUp();
      write(own, shim, handWritten);
      expect(await run([...args], fakeContext(own, options && { ...options, answers: [...options.answers] }).ctx)).toBe(0);
      expect(read(own, shim)).toBe(handWritten);
    }
    const hooksOn = await setUp();
    write(hooksOn, shim, old[0]!);
    const on = fakeContext(hooksOn);
    expect(await run(['init', '--yes', '--hooks'], on.ctx)).toBe(0);
    expect(read(hooksOn, shim)).toBe(current);
    expect(count(on.text())).toBe(1);

    // Read-only runs write nothing
    for (const args of [['init', '--dry-run'], ['doctor', '--json']]) {
      const dir = await setUp();
      write(dir, shim, old[0]!);
      const f = fakeContext(dir);
      expect(await run(args, f.ctx)).toBe(0);
      expect(read(dir, shim)).toBe(old[0]);
      expect(count(f.text())).toBe(0);
    }
  });

  it('doctor reports edit tracking lines and --remove-hooks handles both On spec and edit-tracking hooks', async () => {
    const dir = await setUp();
    installAgentHooks(dir, ['claude', 'cursor'], { kinds: ['gate', 'blink'] });
    writeOnSpecConfig(dir, { blockDone: true });
    writeBlinkConfig(dir, { editTracking: true });

    const doc = fakeContext(dir);
    expect(await run(['doctor'], doc.ctx)).toBe(0);
    expect(doc.text()).toContain('[ok]   Edit tracking: Claude Code (added by Luci)');
    expect(doc.text()).toContain('[info] Edit tracking: not available for Cursor, Copilot and Gemini CLI (side effects not checked)');

    // Non-TTY without --yes prints both Stop and PostToolUse and hints --yes
    const remNoYes = fakeContext(dir, { isTTY: false });
    expect(await run(['doctor', '--remove-hooks'], remNoYes.ctx)).toBe(1);
    expect(remNoYes.text()).toContain('PostToolUse');
    expect(remNoYes.text()).toContain('Run again with --yes to remove them.');
    expect(installedAgentHooks(dir, { kinds: ['blink'] })).toEqual(['claude']);

    // TTY prompt names each agent and event once, though the gate and edit tracking both use Stop
    const remTtyYes = fakeContext(dir, { isTTY: true, answers: ['y'] });
    expect(await run(['doctor', '--remove-hooks'], remTtyYes.ctx)).toBe(0);
    expect(remTtyYes.asked[0]).toBe("This removes Luci's hooks from: .claude/settings.json, .cursor/hooks.json (Claude Code Stop, Claude Code PreToolUse, Claude Code PostToolUse, Cursor stop). Other hooks stay. Remove? [y/N] ");
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);
    expect(readBlinkConfig(dir).editTracking).toBe(false);

    // Reinstall and remove with --yes
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    writeBlinkConfig(dir, { editTracking: true });
    const remYes = fakeContext(dir, { isTTY: false });
    expect(await run(['doctor', '--remove-hooks', '--yes'], remYes.ctx)).toBe(0);
    expect(installedAgentHooks(dir, { kinds: ['blink'] })).toEqual([]);
    expect(readBlinkConfig(dir).editTracking).toBe(false);
  });

  it('Cursor-only project shows only the unsupported-agents edit-tracking line and omits "off"', async () => {
    const dir = tempProject();
    await initProject(dir, { agents: ['cursor'] });
    fs.rmSync(path.join(dir, 'CLAUDE.md'), { force: true });
    const doc = fakeContext(dir);
    await run(['doctor'], doc.ctx);
    expect(doc.text()).toContain('[info] Edit tracking: not available for Cursor, Copilot and Gemini CLI (side effects not checked)');
    expect(doc.text()).not.toContain('off (side effects not checked)');
  });

  it('reports edit tracking as installed when .claude/settings.json still has the old PreToolUse matcher', async () => {
    const dir = await setUp();
    write(dir, '.claude/settings.json', JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit|Write|NotebookEdit',
            hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude --phase pre', timeout: 5 }]
          }
        ],
        PostToolUse: [
          {
            matcher: 'Edit|Write|NotebookEdit',
            hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude', timeout: 15 }]
          }
        ],
        Stop: [
          {
            hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude --phase stop', timeout: 15 }]
          }
        ]
      }
    }, null, 2));

    const doc = fakeContext(dir);
    expect(await run(['doctor'], doc.ctx)).toBe(0);
    expect(doc.text()).toContain('[ok]   Edit tracking: Claude Code (added by Luci)');
    expect(doc.text()).not.toContain('off (side effects not checked)');
  });
});
