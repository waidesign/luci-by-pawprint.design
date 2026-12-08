import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { installedAgentHooks, readBlinkConfig, readOnSpecConfig, writeBlinkConfig } from '@luci-dev/brain';
import { run } from '../src/index.js';
import { fakeContext, readMemory, tempDir, tempProject } from './helpers.js';

describe('luci init', () => {
  it('--yes sets the project up without questions and installs no hooks unless --hooks is passed', async () => {
    const dir = tempProject();
    const f = fakeContext(dir, { isTTY: true });
    expect(await run(['init', '--yes'], f.ctx)).toBe(0);
    expect(f.asked).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.luci', 'brain.json'))).toBe(true);
    expect(f.text()).toContain('Created:');
    expect(f.text()).toContain('+ .luci/rules.md');
    expect(f.text()).toContain('+ CLAUDE.md');
    expect(f.text()).toContain('Your agents read .luci/ through CLAUDE.md and .cursorrules');
    expect(f.text()).toContain('Hooks not added. Run luci init --hooks to add them (changes: .claude/settings.json, .cursor/hooks.json).');
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, '.claude', 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.cursor', 'hooks.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(false);

    // Passing --hooks installs hooks in non-interactive mode
    const dirHooks = tempProject();
    const fh = fakeContext(dirHooks, { isTTY: true });
    expect(await run(['init', '--yes', '--hooks'], fh.ctx)).toBe(0);
    expect(installedAgentHooks(dirHooks)).toEqual(['claude', 'cursor']);
    expect(fs.existsSync(path.join(dirHooks, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(fh.text()).toContain('Hook files: .claude/settings.json, .cursor/hooks.json');
  });

  it('non-TTY init without --hooks installs no hooks, lists only writable files, and names unreadable ones separately', async () => {
    const dir = tempProject({ '.claude/settings.json': '// user comment\n{\n  "permissions": {}\n}\n' });
    const f = fakeContext(dir, { isTTY: false });
    expect(await run(['init'], f.ctx)).toBe(0);
    expect(f.text()).toContain('Hooks not added. Run luci init --hooks to add them (changes: .cursor/hooks.json).');
    expect(f.text()).not.toContain('changes: .claude/settings.json');
    expect(f.text()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe('// user comment\n{\n  "permissions": {}\n}\n');

    // When all target hook files are unreadable, no "(changes: ...)" list is printed
    const dirAllBad = tempProject({
      '.claude/settings.json': '// comment\n{}\n',
      '.cursor/hooks.json': '{ broken'
    });
    const fAll = fakeContext(dirAllBad, { isTTY: false });
    expect(await run(['init'], fAll.ctx)).toBe(0);
    expect(fAll.text()).toContain('Hooks not added.');
    expect(fAll.text()).not.toContain('(changes:');
    expect(fAll.text()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
    expect(fAll.text()).toContain("Couldn't read .cursor/hooks.json, so Luci didn't change it.");

    // When both commented files already have on-spec-gate.mjs added by hand, init --yes --hooks lists them under "Added by hand:" and omits "Hook files:",
    // and warns without failing (exit 0) because edit tracking can't be added to the commented .claude/settings.json
    const claudeHand = '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/hooks/on-spec-gate.mjs --agent claude" }] }] }\n}\n';
    const cursorHand = '{\n  // hand-added\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/hooks/on-spec-gate.mjs --agent cursor" }] }\n}\n';
    const dirHand = tempProject({
      '.claude/settings.json': claudeHand,
      '.cursor/hooks.json': cursorHand
    });
    const fHand = fakeContext(dirHand, { isTTY: true });
    expect(await run(['init', '--yes', '--hooks'], fHand.ctx)).toBe(0);
    expect(readOnSpecConfig(dirHand).blockDone).toBe(true);
    expect(readBlinkConfig(dirHand)).toEqual({});
    expect(fHand.text()).toContain('Added by hand: .claude/settings.json, .cursor/hooks.json.');
    expect(fHand.text()).not.toContain('Hook files:');
    expect(fHand.text()).toContain('Edit tracking: no agent hooks were added.');
    expect(fHand.errors()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
    expect(fs.readFileSync(path.join(dirHand, '.claude', 'settings.json'), 'utf8')).toBe(claudeHand);
    expect(fs.readFileSync(path.join(dirHand, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorHand);

    // Mixed: one hand-added and one writable lists them separately (and edit tracking failure still exits 0)
    const dirMix = tempProject({ '.claude/settings.json': claudeHand });
    const fMix = fakeContext(dirMix, { isTTY: true });
    expect(await run(['init', '--yes', '--hooks'], fMix.ctx)).toBe(0);
    expect(fMix.text()).toContain('Hook files: .cursor/hooks.json.');
    expect(fMix.text()).toContain('Added by hand: .claude/settings.json.');
    expect(fMix.text()).not.toContain('Hook files: .claude/settings.json');
    expect(fMix.text()).toContain('Edit tracking: no agent hooks were added.');
    expect(fMix.errors()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
  });

  it('recognises hand-added gate + blink hooks together in commented .claude/settings.json on init --yes --hooks', async () => {
    const claudeHandBoth = '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/hooks/on-spec-gate.mjs --agent claude" }] }, { "hooks": [{ "type": "command", "command": "node .luci/hooks/blink-hook.mjs --agent claude --phase stop" }] }], "PreToolUse": [{ "matcher": "Edit|Write|NotebookEdit", "hooks": [{ "type": "command", "command": "node .luci/hooks/blink-hook.mjs --agent claude --phase pre" }] }], "PostToolUse": [{ "matcher": "Edit|Write|NotebookEdit", "hooks": [{ "type": "command", "command": "node .luci/hooks/blink-hook.mjs --agent claude" }] }] }\n}\n';
    const cursorHand = '{\n  // hand-added\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/hooks/on-spec-gate.mjs --agent cursor" }] }\n}\n';
    const dir = tempProject({
      '.claude/settings.json': claudeHandBoth,
      '.cursor/hooks.json': cursorHand
    });
    const f = fakeContext(dir, { isTTY: true });
    expect(await run(['init', '--yes', '--hooks'], f.ctx)).toBe(0);
    expect(readOnSpecConfig(dir).blockDone).toBe(true);
    expect(readBlinkConfig(dir).editTracking).toBe(true);
    expect(f.text()).toContain('Added by hand: .claude/settings.json, .cursor/hooks.json.');
    expect(f.text()).toContain('Edit tracking: enabled for Claude Code. Added by hand: .claude/settings.json.');
    expect(f.text()).not.toContain('Hook files:');
    expect(f.errors()).toBe('');
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(claudeHandBoth);
    expect(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorHand);
  });

  it('init --yes --hooks exits non-zero when any hook file cannot be parsed and names only added agents', async () => {
    const rawCommented = '// user comment\n{\n  "permissions": {}\n}\n';
    const dir = tempProject({ '.claude/settings.json': rawCommented });
    const f = fakeContext(dir, { isTTY: true });
    expect(await run(['init', '--yes', '--hooks'], f.ctx)).toBe(1);
    expect(f.errors()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
    expect(f.text()).toContain('On spec gate: enabled for Cursor. Best effort in Cursor.');
    expect(f.text()).not.toContain('Enforced in Claude Code');
    expect(f.text()).not.toContain('enabled for Claude Code');
    expect(f.text()).not.toContain('enabled for claude');
    expect(f.text()).toContain('Hook files: .cursor/hooks.json.');
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(rawCommented);
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(installedAgentHooks(dir)).toEqual(['cursor']);

    // When no hooks can be added, never say "enabled" and keep gate off
    const dirNone = tempProject({
      '.claude/settings.json': '// comment\n{}\n',
      '.cursor/hooks.json': '{ broken'
    });
    const fn = fakeContext(dirNone, { isTTY: true });
    expect(await run(['init', '--yes', '--hooks'], fn.ctx)).toBe(1);
    expect(fn.text()).toContain('On spec gate: no agent hooks were added.');
    expect(fn.text()).not.toContain('enabled');
    expect(readOnSpecConfig(dirNone).blockDone).toBe(false);
  });

  it('asks for the goal and rules in a terminal', async () => {
    const dir = tempProject();
    // Goal, then the skills question (nothing matches this goal, so it isn't asked), packs (none fit), rules
    const f = fakeContext(dir, { isTTY: true, answers: ['Flight control software for a drone', 'Use UTC everywhere', ''] });
    expect(await run(['init'], f.ctx)).toBe(0);
    expect(readMemory(dir, 'context.md')).toContain('## Project Goal\nFlight control software for a drone');
    expect(readMemory(dir, 'rules.md')).toContain('- Use UTC everywhere');
  });

  it('asks nothing when not in a terminal, unless -i', async () => {
    const dir = tempProject();
    const quiet = fakeContext(dir, { isTTY: false });
    await run(['init'], quiet.ctx);
    expect(quiet.asked).toEqual([]);

    const asked = fakeContext(dir, { isTTY: false, answers: ['Goal from a pipe'] });
    await run(['init', '-i'], asked.ctx);
    expect(readMemory(dir, 'context.md')).toContain('Goal from a pipe');
  });

  it('init -i with n or EOF leaves index.html untouched and skips toolbar (B-76)', async () => {
    const htmlContent = '<!DOCTYPE html><html><head></head><body><h1>Hello</h1></body></html>';

    // Answering 'n' to toolbar offer (Goal, packs=n, Rule, finish rules, step 5 On spec gate=Enter/Yes, step 6 edit tracking=Enter/Yes, toolbar=n)
    const dirN = tempProject({ 'index.html': htmlContent });
    const fN = fakeContext(dirN, { isTTY: true, answers: ['Goal', 'n', 'Rule', '', '', '', 'n'] });
    expect(await run(['init', '-i'], fN.ctx)).toBe(0);
    expect(fs.readFileSync(path.join(dirN, 'index.html'), 'utf8')).toBe(htmlContent);
    expect(fN.text()).toContain('Not added.');

    // EOF before toolbar offer
    const dirEOF = tempProject({ 'index.html': htmlContent });
    const fEOF = fakeContext(dirEOF, { isTTY: true, answers: ['Goal', 'n', 'Rule', ''] });
    expect(await run(['init', '-i'], fEOF.ctx)).toBe(0);
    expect(fs.readFileSync(path.join(dirEOF, 'index.html'), 'utf8')).toBe(htmlContent);
  });

  it('running again lists the kept files', async () => {
    const dir = tempProject();
    await run(['init', '--yes'], fakeContext(dir).ctx);
    const f = fakeContext(dir);
    await run(['init', '--yes'], f.ctx);
    expect(f.text()).toContain('Kept as they are:');
    expect(f.text()).toContain('= .luci/rules.md (exists)');
    expect(f.text()).toContain('= CLAUDE.md (up to date)');
  });

  it('--dry-run writes nothing and says what it would do', async () => {
    const dir = tempProject();
    const f = fakeContext(dir, { isTTY: true });
    expect(await run(['init', '--dry-run'], f.ctx)).toBe(0);
    expect(f.text()).toContain('dry run: nothing is written');
    expect(f.text()).toContain('Would create:');
    expect(f.asked).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(['package.json']);
  });

  it('--agents adds Codex, Gemini CLI, Copilot or the generic file; doctor then checks them', async () => {
    const dir = tempProject();
    const f = fakeContext(dir);
    expect(await run(['init', '--yes', '--agents', 'codex,gemini'], f.ctx)).toBe(0);
    expect(f.text()).toContain('Your agents read .luci/ through CLAUDE.md, .cursorrules, AGENTS.md and GEMINI.md');
    expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(true);
    const all = fakeContext(dir);
    expect(await run(['init', '--yes', '--agents=all'], all.ctx)).toBe(0);
    expect(fs.existsSync(path.join(dir, '.github', 'copilot-instructions.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'AGENT_INSTRUCTIONS.md'))).toBe(true);
    const doc = fakeContext(dir);
    await run(['doctor'], doc.ctx);
    expect(doc.text()).toContain('.github/copilot-instructions.md');
    const bad = fakeContext(dir);
    expect(await run(['init', '--agents', 'windsurf'], bad.ctx)).toBe(1);
    expect(bad.errors()).toContain('Unknown agent "windsurf"');
  });

  it('rejects unknown options', async () => {
    const f = fakeContext(tempProject());
    expect(await run(['init', '--frobnicate'], f.ctx)).toBe(1);
    expect(f.errors()).toContain('Unknown option for init: --frobnicate');
  });

  it('prints the global install tip when luci is not on PATH (or ran via npx), plus the PowerShell tip on Windows, and neither when on PATH', async () => {
    const dir = tempProject();
    const binDir = tempProject({ 'luci': '#!/bin/sh\n', 'luci.cmd': '@echo off\r\n' });
    const npxDir = path.join(dir, '_npx', '123', 'node_modules', '.bin');
    fs.mkdirSync(npxDir, { recursive: true });
    fs.writeFileSync(path.join(npxDir, 'luci'), '', 'utf8');
    fs.writeFileSync(path.join(npxDir, 'luci.cmd'), '', 'utf8');

    // Missing from PATH on macOS/Linux: prints global install tip only
    const macNoPath = fakeContext(dir, { pathEnv: npxDir, platform: 'darwin' });
    expect(await run(['init', '--yes'], macNoPath.ctx)).toBe(0);
    expect(macNoPath.text()).toContain('Install once for short commands: npm install -g @luci-dev/cli');
    expect(macNoPath.text()).not.toContain('In PowerShell, if `luci` is blocked, use `luci.cmd`.');

    // Missing from PATH on Windows: prints both lines
    const winNoPath = fakeContext(dir, { pathEnv: npxDir, platform: 'win32' });
    expect(await run(['init', '--yes'], winNoPath.ctx)).toBe(0);
    expect(winNoPath.text()).toContain('Install once for short commands: npm install -g @luci-dev/cli');
    expect(winNoPath.text()).toContain('In PowerShell, if `luci` is blocked, use `luci.cmd`.');

    // Present on PATH: prints neither line
    const onPathWin = fakeContext(dir, { pathEnv: binDir, platform: 'win32' });
    expect(await run(['init', '--yes'], onPathWin.ctx)).toBe(0);
    expect(onPathWin.text()).not.toContain('Install once for short commands: npm install -g @luci-dev/cli');
    expect(onPathWin.text()).not.toContain('In PowerShell, if `luci` is blocked, use `luci.cmd`.');
  });

  it('warns on wrapper folder in --yes mode and offers to initialize inside the nested project in interactive mode', async () => {
    // Non-interactive: prints warning naming nested folder without silently moving
    const dirYes = tempProject({
      'my-app-main/package.json': JSON.stringify({ name: 'my-app', dependencies: { react: '^18' } }),
      'my-app-main/index.html': '<!doctype html><html><body><div id="root"></div></body></html>'
    });
    // Remove default package.json added by tempProject so dirYes is a true empty wrapper
    fs.rmSync(path.join(dirYes, 'package.json'), { force: true });
    const fYes = fakeContext(dirYes);
    expect(await run(['init', '--yes'], fYes.ctx)).toBe(0);
    expect(fYes.text()).toContain('Warning: This folder looks like a wrapper around `my-app-main/`');

    // Interactive: accepting Enter switches init into my-app-main/ and detects React + offers toolbar
    const dirInt = tempProject({
      'my-app-main/package.json': JSON.stringify({ name: 'my-app', dependencies: { react: '^18' } }),
      'my-app-main/index.html': '<!doctype html><html><body><div id="root"></div></body></html>'
    });
    fs.rmSync(path.join(dirInt, 'package.json'), { force: true });
    // Answers: wrapper=Enter(Yes), goal='', packs='n', rules='', step5-gate=Enter(Yes), step6-blink=Enter(Yes), toolbar=Enter(Yes)
    const fInt = fakeContext(dirInt, { isTTY: true, answers: ['', '', 'n', '', '', '', ''] });
    expect(await run(['init', '-i'], fInt.ctx)).toBe(0);
    expect(fs.existsSync(path.join(dirInt, 'my-app-main', '.luci', 'brain.json'))).toBe(true);
    expect(fs.existsSync(path.join(dirInt, '.luci'))).toBe(false);
    expect(fs.readFileSync(path.join(dirInt, 'my-app-main', 'index.html'), 'utf8')).toContain('luci:toolbar');
  });

  it('migrates old .luci/local/ hooks with --hooks or interactive consent, never overwrites malformed files, and warns when git ignores .luci/hooks/', async () => {
    const claudeOld = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .luci/local/on-spec-gate.mjs --agent claude', timeout: 15 }] }] }
    }, null, 2);
    const dirNoFlag = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old\n',
      '.claude/settings.json': claudeOld
    });
    // Non-interactive without --hooks does not migrate
    expect(await run(['init', '--yes'], fakeContext(dirNoFlag).ctx)).toBe(0);
    expect(fs.readFileSync(path.join(dirNoFlag, '.claude', 'settings.json'), 'utf8')).toBe(claudeOld);
    expect(fs.existsSync(path.join(dirNoFlag, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);

    // Non-interactive with --hooks migrates writable files and removes old shim
    const fYesHooks = fakeContext(dirNoFlag);
    expect(await run(['init', '--yes', '--hooks'], fYesHooks.ctx)).toBe(0);
    expect(fYesHooks.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fs.existsSync(path.join(dirNoFlag, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(dirNoFlag, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    const claudeUpdated = JSON.parse(fs.readFileSync(path.join(dirNoFlag, '.claude', 'settings.json'), 'utf8'));
    expect(claudeUpdated.hooks.Stop[0].hooks[0].command).toBe('node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude');

    // Interactive init asks approved wording and respects 'n' vs 'y', plus git check-ignore warning
    const dirInt = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old\n',
      '.claude/settings.json': claudeOld,
      '.gitignore': '.luci/hooks/\n'
    });
    execFileSync('git', ['init'], { cwd: dirInt, stdio: 'pipe' });
    const fDecline = fakeContext(dirInt, { isTTY: true, answers: ['', 'n', '', 'n', 'n'] });
    expect(await run(['init', '-i'], fDecline.ctx)).toBe(0);
    expect(fDecline.asked.some(q => q.includes("Move Luci's hooks to .luci/hooks/? This changes: .claude/settings.json."))).toBe(true);
    expect(fs.readFileSync(path.join(dirInt, '.claude', 'settings.json'), 'utf8')).toBe(claudeOld);

    const fAccept = fakeContext(dirInt, { isTTY: true, answers: ['', 'n', '', 'y', 'n'] });
    expect(await run(['init', '-i'], fAccept.ctx)).toBe(0);
    expect(fAccept.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fAccept.text()).toContain("[warn] Git ignores .luci/hooks/, so other copies won't run Luci's hooks. Stop ignoring it, or run luci doctor --remove-hooks.");
    expect(fs.existsSync(path.join(dirInt, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(false);
  });

  it('Saved: summary omits hand-added hook files in interactive init', async () => {
    const claudeHand = '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node \\"${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs\\" --agent claude" }] }] }\n}\n';
    const cursorHand = '{\n  // hand-added\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/hooks/on-spec-gate.mjs --agent cursor" }] }\n}\n';

    // Mixed: Claude Code added by hand, Cursor written by Luci -> Saved: lists only .cursor/hooks.json
    const dirMix = tempProject({ '.claude/settings.json': claudeHand });
    const fMix = fakeContext(dirMix, { isTTY: true, answers: ['', 'n', '', ''] });
    expect(await run(['init', '-i'], fMix.ctx)).toBe(0);
    const savedMix = fMix.text().slice(fMix.text().indexOf('Saved:'));
    expect(savedMix).toContain('- On spec gate (.cursor/hooks.json)');
    expect(savedMix).not.toContain('.claude/settings.json');

    // Manual only: both added by hand -> Saved: shows (enabled; hooks added by hand)
    const dirManual = tempProject({
      '.claude/settings.json': claudeHand,
      '.cursor/hooks.json': cursorHand
    });
    const fManual = fakeContext(dirManual, { isTTY: true, answers: ['', 'n', '', ''] });
    expect(await run(['init', '-i'], fManual.ctx)).toBe(0);
    const savedManual = fManual.text().slice(fManual.text().indexOf('Saved:'));
    expect(savedManual).toContain('- On spec gate (enabled; hooks added by hand)');
    expect(savedManual).not.toContain('.claude/settings.json');
    expect(savedManual).not.toContain('.cursor/hooks.json');
  });

  it('checks git ignore in init for an app subfolder inside a parent repo (with spaces) and stays quiet outside git', async () => {
    const outer = tempDir('luci-mono-init ');
    const appDir = path.join(outer, 'apps', 'my app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'web-app' }), 'utf8');

    // Outside any git repo -> no warning, no error
    const noGit = fakeContext(appDir);
    expect(await run(['init', '--yes', '--hooks'], noGit.ctx)).toBe(0);
    expect(noGit.text()).not.toContain('Git ignores .luci/hooks/');
    expect(noGit.errors()).toBe('');

    // Top-level git init without ignore line -> no warning
    execFileSync('git', ['init'], { cwd: outer, stdio: 'pipe' });
    const notIgnored = fakeContext(appDir);
    expect(await run(['init', '--yes', '--hooks'], notIgnored.ctx)).toBe(0);
    expect(notIgnored.text()).not.toContain('Git ignores .luci/hooks/');

    // Top-level .gitignore ignores .luci/hooks/ -> warning shown
    fs.writeFileSync(path.join(outer, '.gitignore'), '**/.luci/hooks/\n', 'utf8');
    const ignored = fakeContext(appDir);
    expect(await run(['init', '--yes', '--hooks'], ignored.ctx)).toBe(0);
    expect(ignored.text()).toContain("[warn] Git ignores .luci/hooks/, so other copies won't run Luci's hooks. Stop ignoring it, or run luci doctor --remove-hooks.");
  });

  it('keeps Couldn\'t read on a commented .codex/hooks.json without Luci hook, and handles uneditable vs mixed old-location hooks cleanly', async () => {
    // 1. Commented .codex/hooks.json without Luci hook still shows 0.8.1 Couldn't read message on init --hooks
    const codexNoHook = '{\n  // user comment\n  "hooks": {}\n}\n';
    const dirUnparseable = tempProject({ '.codex/hooks.json': codexNoHook });
    const fUnparseable = fakeContext(dirUnparseable, { isTTY: true });
    expect(await run(['init', '--yes', '--hooks', '--agents', 'codex'], fUnparseable.ctx)).toBe(1);
    expect(fUnparseable.errors()).toContain("Couldn't read .codex/hooks.json, so Luci didn't change it.");
    expect(fs.readFileSync(path.join(dirUnparseable, '.codex', 'hooks.json'), 'utf8')).toBe(codexNoHook);

    // 2. Old-location hook only in commented .codex/hooks.json: shows by-hand line, skips move question, writes new shim, keeps old shim and file untouched
    const codexOld = '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/local/on-spec-gate.mjs --agent codex" }] }] }\n}\n';
    const dirManualOnly = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old shim\n',
      '.codex/hooks.json': codexOld
    });
    const fManualInt = fakeContext(dirManualOnly, { isTTY: true, answers: ['', 'n', '', 'n'] });
    expect(await run(['init', '-i'], fManualInt.ctx)).toBe(0);
    expect(fManualInt.asked.some(q => q.includes("Move Luci's hooks"))).toBe(false);
    expect(fManualInt.text()).toContain("[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.");
    expect(fManualInt.text()).not.toContain('Run luci init to move them.');
    expect(fManualInt.text()).not.toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fManualInt.text()).not.toContain("Couldn't read .codex/hooks.json");
    expect(fManualInt.text()).not.toContain('\u2014');
    expect(fs.readFileSync(path.join(dirManualOnly, '.codex', 'hooks.json'), 'utf8')).toBe(codexOld);
    expect(fs.existsSync(path.join(dirManualOnly, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(dirManualOnly, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);

    // Non-interactive init --yes without --hooks shows the by-hand line, writes the file, and leaves an existing shim untouched
    const dirManualYes = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old shim\n',
      '.codex/hooks.json': codexOld
    });
    const fManualYes = fakeContext(dirManualYes, { isTTY: false });
    expect(await run(['init', '--yes'], fManualYes.ctx)).toBe(0);
    expect(fManualYes.text()).toContain("[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.");
    expect(fManualYes.text()).not.toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fManualYes.errors()).toBe('');
    expect(fManualYes.text()).not.toContain('\u2014');
    expect(fs.readFileSync(path.join(dirManualYes, '.codex', 'hooks.json'), 'utf8')).toBe(codexOld);
    expect(fs.existsSync(path.join(dirManualYes, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(dirManualYes, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);

    // Existing .luci/hooks/on-spec-gate.mjs is left as it is on init --yes and init -i
    const existingShim = '// existing shim\n';
    fs.writeFileSync(path.join(dirManualYes, '.luci', 'hooks', 'on-spec-gate.mjs'), existingShim, 'utf8');
    expect(await run(['init', '--yes'], fakeContext(dirManualYes, { isTTY: false }).ctx)).toBe(0);
    expect(fs.readFileSync(path.join(dirManualYes, '.luci', 'hooks', 'on-spec-gate.mjs'), 'utf8')).toBe(existingShim);
    expect(await run(['init', '-i'], fakeContext(dirManualYes, { isTTY: true, answers: ['', 'n', '', 'n'] }).ctx)).toBe(0);
    expect(fs.readFileSync(path.join(dirManualYes, '.luci', 'hooks', 'on-spec-gate.mjs'), 'utf8')).toBe(existingShim);

    // Also non-interactive init --yes --hooks shows the by-hand line and never prints Moved or Couldn't read
    const fManualHooks = fakeContext(dirManualOnly, { isTTY: false });
    expect(await run(['init', '--yes', '--hooks', '--agents', 'codex'], fManualHooks.ctx)).toBe(0);
    expect(fManualHooks.text()).toContain("[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.");
    expect(fManualHooks.text()).not.toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fManualHooks.errors()).toBe('');
    expect(fManualHooks.text()).not.toContain('\u2014');
    expect(fs.readFileSync(path.join(dirManualOnly, '.codex', 'hooks.json'), 'utf8')).toBe(codexOld);
    expect(fs.existsSync(path.join(dirManualOnly, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);

    // Both commented .codex/hooks.json and commented .cursor/hooks.json give two by-hand lines, each exactly once, and leave both files unchanged
    const cursorOld = '{\n  // hand-added\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/local/on-spec-gate.mjs --agent cursor" }] }\n}\n';
    const codexLine = "[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.";
    const cursorLine = "[warn] Agent hooks: old hook location in .cursor/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.";
    const countOccurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

    const dirTwoManualYes = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old shim\n',
      '.codex/hooks.json': codexOld,
      '.cursor/hooks.json': cursorOld
    });
    const fTwoYes = fakeContext(dirTwoManualYes, { isTTY: false });
    expect(await run(['init', '--yes'], fTwoYes.ctx)).toBe(0);
    expect(countOccurrences(fTwoYes.text(), codexLine)).toBe(1);
    expect(countOccurrences(fTwoYes.text(), cursorLine)).toBe(1);
    expect(fs.existsSync(path.join(dirTwoManualYes, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.readFileSync(path.join(dirTwoManualYes, '.codex', 'hooks.json'), 'utf8')).toBe(codexOld);
    expect(fs.readFileSync(path.join(dirTwoManualYes, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorOld);

    const dirTwoManualInt = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old shim\n',
      '.codex/hooks.json': codexOld,
      '.cursor/hooks.json': cursorOld
    });
    const fTwoInt = fakeContext(dirTwoManualInt, { isTTY: true, answers: ['', 'n', '', 'n'] });
    expect(await run(['init', '-i'], fTwoInt.ctx)).toBe(0);
    expect(countOccurrences(fTwoInt.text(), codexLine)).toBe(1);
    expect(countOccurrences(fTwoInt.text(), cursorLine)).toBe(1);
    expect(fs.existsSync(path.join(dirTwoManualInt, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.readFileSync(path.join(dirTwoManualInt, '.codex', 'hooks.json'), 'utf8')).toBe(codexOld);
    expect(fs.readFileSync(path.join(dirTwoManualInt, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorOld);

    const fTwoHooks = fakeContext(dirTwoManualYes, { isTTY: false });
    expect(await run(['init', '--yes', '--hooks'], fTwoHooks.ctx)).toBe(0);
    expect(countOccurrences(fTwoHooks.text(), codexLine)).toBe(1);
    expect(countOccurrences(fTwoHooks.text(), cursorLine)).toBe(1);
    expect(fs.readFileSync(path.join(dirTwoManualYes, '.codex', 'hooks.json'), 'utf8')).toBe(codexOld);
    expect(fs.readFileSync(path.join(dirTwoManualYes, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorOld);

    // 3. Mixed: editable .claude/settings.json + commented .codex/hooks.json
    const claudeOld = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .luci/local/on-spec-gate.mjs --agent claude', timeout: 15 }] }] }
    }, null, 2);
    const dirMixed = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old shim\n',
      '.claude/settings.json': claudeOld,
      '.codex/hooks.json': codexOld
    });
    const fMixed = fakeContext(dirMixed, { isTTY: true, answers: ['', 'n', '', 'y', '', 'n'] });
    expect(await run(['init', '-i'], fMixed.ctx)).toBe(0);
    const movePrompt = fMixed.asked.find(q => q.includes("Move Luci's hooks"));
    expect(movePrompt).toContain('.claude/settings.json');
    expect(movePrompt).not.toContain('.codex/hooks.json');
    expect(fMixed.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fMixed.text()).toContain("[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand.");
    expect(fMixed.text()).not.toContain("Couldn't read .codex/hooks.json");
    expect(fMixed.text()).not.toContain('\u2014');
    expect(fs.readFileSync(path.join(dirMixed, '.codex', 'hooks.json'), 'utf8')).toBe(codexOld);
    expect(fs.existsSync(path.join(dirMixed, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(true);
    const claudeMoved = JSON.parse(fs.readFileSync(path.join(dirMixed, '.claude', 'settings.json'), 'utf8'));
    expect(claudeMoved.hooks.Stop[0].hooks[0].command).toBe('node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude');

    // 4. Editable only: old script is removed after the move
    const dirEditable = tempProject({
      '.luci/local/on-spec-gate.mjs': '// old shim\n',
      '.claude/settings.json': claudeOld
    });
    const fEditable = fakeContext(dirEditable, { isTTY: true, answers: ['', 'n', '', 'y', '', 'n'] });
    expect(await run(['init', '-i'], fEditable.ctx)).toBe(0);
    expect(fEditable.text()).toContain("Moved Luci's hooks to .luci/hooks/.");
    expect(fEditable.text()).not.toContain('\u2014');
    expect(fs.existsSync(path.join(dirEditable, '.luci', 'local', 'on-spec-gate.mjs'))).toBe(false);
  });

  it('init --hooks installs Claude Code edit tracking unless blink.editTracking is false', async () => {
    const dir = tempProject();
    const f = fakeContext(dir, { isTTY: false });
    expect(await run(['init', '--yes', '--hooks'], f.ctx)).toBe(0);
    expect(f.text()).toContain('Edit tracking: enabled for Claude Code. Hook files: .claude/settings.json.');
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'blink-hook.mjs'))).toBe(true);
    expect(readBlinkConfig(dir)).toEqual({ editTracking: true });

    const claudeCfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeCfg.hooks.PreToolUse).toEqual([
      {
        matcher: 'Edit|Write|NotebookEdit|Bash|PowerShell',
        hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude --phase pre', timeout: 5 }]
      }
    ]);
    expect(claudeCfg.hooks.PostToolUse).toEqual([
      {
        matcher: 'Edit|Write|NotebookEdit',
        hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude', timeout: 15 }]
      }
    ]);

    // Existing install with old PreToolUse matcher upgrades via init --hooks without duplicates,
    // stays recognised by luci doctor, and is removed by luci doctor --remove-hooks --yes
    claudeCfg.hooks.PreToolUse[0].matcher = 'Edit|Write|NotebookEdit';
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), `${JSON.stringify(claudeCfg, null, 2)}\n`, 'utf8');
    const fUpgrade = fakeContext(dir, { isTTY: false });
    expect(await run(['init', '--yes', '--hooks'], fUpgrade.ctx)).toBe(0);
    const upgradedCfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(upgradedCfg.hooks.PreToolUse).toHaveLength(1);
    expect(upgradedCfg.hooks.PreToolUse[0].matcher).toBe('Edit|Write|NotebookEdit|Bash|PowerShell');
    expect(upgradedCfg.hooks.PostToolUse).toHaveLength(1);

    const fDoctor = fakeContext(dir, { isTTY: false });
    expect(await run(['doctor'], fDoctor.ctx)).toBe(0);
    expect(fDoctor.text()).toContain('[ok]   Edit tracking: Claude Code (added by Luci)');

    const fRemove = fakeContext(dir, { isTTY: false });
    expect(await run(['doctor', '--remove-hooks', '--yes'], fRemove.ctx)).toBe(0);
    const afterRemoveCfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(afterRemoveCfg.hooks).toBeUndefined();

    // When blink.editTracking is explicitly false, init --hooks skips edit tracking while keeping On spec gate
    const dirOff = tempProject();
    expect(await run(['init', '--yes'], fakeContext(dirOff, { isTTY: false }).ctx)).toBe(0);
    writeBlinkConfig(dirOff, { editTracking: false });
    const fOff = fakeContext(dirOff, { isTTY: false });
    expect(await run(['init', '--yes', '--hooks'], fOff.ctx)).toBe(0);
    expect(fOff.text()).toContain('On spec gate: enabled for Claude Code, Cursor.');
    expect(fOff.text()).not.toContain('Edit tracking: enabled');
    expect(readBlinkConfig(dirOff)).toEqual({ editTracking: false });
    expect(fs.existsSync(path.join(dirOff, '.luci', 'hooks', 'blink-hook.mjs'))).toBe(false);
  });
});
