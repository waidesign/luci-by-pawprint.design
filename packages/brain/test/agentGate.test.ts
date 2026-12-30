import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LAYOUT_VERSION } from '@luci-dev/format';
import type { BlinkEditRecord, SpecComponent } from '@luci-dev/format/capture';
import {
  HOOKS_DOCS_URL,
  SpecStore,
  evaluateAgentGate,
  hasManualGateHook,
  inspectAgentHooks,
  installAgentHooks,
  installedAgentHooks,
  isHooksDirGitIgnored,
  migrateAgentHooks,
  readJsonObject,
  readOnSpecConfig,
  removeAgentHooks,
  stripJsonComments,
  targetGateHookFiles,
  writeGateShim,
  writeOnSpecConfig
} from '../src/index.js';

const temps: string[] = [];
function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-agent-gate-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, '.luci', 'local'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.luci', 'brain.json'), JSON.stringify({
    layout: LAYOUT_VERSION,
    generatedBy: 'luci',
    project: {
      name: 'demo',
      framework: 'react',
      languages: ['ts'],
      packageManager: 'pnpm',
      hasUi: true,
      uiLibraries: [],
      testing: ['vitest'],
      commands: { dev: null, build: null, test: null, lint: null, typecheck: null }
    },
    precedence: ['safety'],
    files: {}
  }, null, 2));
  // The rule makeDrift's component drifts from
  fs.mkdirSync(path.join(dir, '.luci', 'design'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.luci', 'design', 'card.design.md'), '# Card\n');
  return dir;
}

function makeDrift(overrides: Partial<SpecComponent> = {}): SpecComponent {
  return {
    id: '.pricing-card::/pricing',
    name: 'Pricing Card',
    selector: '.pricing-card',
    page: 'http://127.0.0.1:3000/pricing',
    ruleFile: '.luci/design/card.design.md',
    state: 'drift',
    checkedAt: '2026-11-29T12:00:00.000Z',
    widthsChecked: [375, 1440],
    matches: 8,
    differences: [{
      kind: 'style',
      part: 'container',
      property: 'padding',
      expected: '16px (--space-4)',
      actual: '14px',
      width: 1440,
      comment: 'padding 14px, rule says 16px (--space-4)',
      priority: 'medium'
    }],
    fixRounds: 0,
    needsHuman: false,
    ...overrides
  };
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('onSpec config in brain.json', () => {
  it('defaults to blockDone: true, hoverBadge: false and preserves other keys on write', () => {
    const dir = makeProject();
    expect(readOnSpecConfig(dir)).toEqual({ blockDone: true, hoverBadge: false });

    const updated = writeOnSpecConfig(dir, { blockDone: false, hoverBadge: true });
    expect(updated).toEqual({ blockDone: false, hoverBadge: true });
    expect(readOnSpecConfig(dir)).toEqual({ blockDone: false, hoverBadge: true });

    const raw = JSON.parse(fs.readFileSync(path.join(dir, '.luci', 'brain.json'), 'utf8'));
    expect(raw.project.name).toBe('demo');
    expect(raw.onSpec).toEqual({ blockDone: false, hoverBadge: true });
  });
});

describe('installAgentHooks & removeAgentHooks', () => {
  it('installs non-destructively for claude, cursor, and codex, is idempotent, and removes cleanly', () => {
    const dir = makeProject();
    // Pre-existing user hooks that must be preserved
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] }
    }, null, 2));
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor', 'hooks.json'), JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: 'echo cursor-user' }] }
    }, null, 2));

    const first = installAgentHooks(dir, ['claude', 'cursor', 'codex', 'gemini']);
    expect(first.shim).toBe('.luci/hooks/on-spec-gate.mjs');
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.luci', '.ignore'))).toBe(true);
    expect(first.results.map(r => [r.agent, r.action])).toEqual([
      ['claude', 'updated'],
      ['cursor', 'updated'],
      ['codex', 'created']
    ]);
    expect(installedAgentHooks(dir)).toEqual(['claude', 'cursor', 'codex']);

    const claudeCfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeCfg.permissions).toEqual({ allow: ['Read'] });
    expect(claudeCfg.hooks.Stop).toHaveLength(2);
    expect(claudeCfg.hooks.Stop[1].hooks[0].command).toBe('node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude');

    const cursorCfg = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
    expect(cursorCfg.version).toBe(1);
    expect(cursorCfg.hooks.stop).toHaveLength(2);
    expect(cursorCfg.hooks.stop[1]).toEqual({
      command: 'node .luci/hooks/on-spec-gate.mjs --agent cursor',
      loop_limit: 2
    });

    const codexCfg = JSON.parse(fs.readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8'));
    expect(codexCfg.hooks.Stop[0].hooks[0].command).toBe('node .luci/hooks/on-spec-gate.mjs --agent codex');

    // Re-running is idempotent
    const second = installAgentHooks(dir, ['claude', 'cursor', 'codex']);
    expect(second.results.every(r => r.action === 'unchanged')).toBe(true);
    expect(second.results.find(r => r.agent === 'codex')?.note).toBe(
      'Best effort: Codex asks you to approve new hooks with /hooks.'
    );
    expect(second.results.find(r => r.agent === 'codex')?.note).not.toContain('hooks = true');

    // Removing removes only Luci's entries
    const removed = removeAgentHooks(dir);
    expect(removed).toHaveLength(3);
    expect(installedAgentHooks(dir)).toEqual([]);
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeAfter.hooks.Stop).toHaveLength(1);
    expect(claudeAfter.hooks.Stop[0].hooks[0].command).toBe('echo user-hook');
    const cursorAfter = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
    expect(cursorAfter.hooks.stop).toHaveLength(1);
    expect(cursorAfter.hooks.stop[0].command).toBe('echo cursor-user');
  });

  it('never overwrites unparseable, commented, or trailing-comma settings files and reports the docs link', () => {
    const dir = makeProject();
    const claudeCommented = '{\n  // user comment\n  "permissions": { "allow": ["Read"] }\n}\n';
    const cursorTrailingComma = '{\n  "version": 1,\n  "hooks": { "stop": [{ "command": "echo keep" },] },\n}\n';
    const codexMalformed = '{ not valid json';

    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), claudeCommented, 'utf8');
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor', 'hooks.json'), cursorTrailingComma, 'utf8');
    fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.codex', 'hooks.json'), codexMalformed, 'utf8');

    const res = installAgentHooks(dir, ['claude', 'cursor', 'codex']);
    expect(res.shim).toBe('.luci/hooks/on-spec-gate.mjs');
    expect(res.results).toEqual([
      {
        agent: 'claude',
        file: '.claude/settings.json',
        action: 'error',
        error: `Couldn't read .claude/settings.json, so Luci didn't change it. Fix the file, or add Luci's hook by hand: ${HOOKS_DOCS_URL}.`
      },
      {
        agent: 'cursor',
        file: '.cursor/hooks.json',
        action: 'error',
        error: `Couldn't read .cursor/hooks.json, so Luci didn't change it. Fix the file, or add Luci's hook by hand: ${HOOKS_DOCS_URL}.`
      },
      {
        agent: 'codex',
        file: '.codex/hooks.json',
        action: 'error',
        error: `Couldn't read .codex/hooks.json, so Luci didn't change it. Fix the file, or add Luci's hook by hand: ${HOOKS_DOCS_URL}.`
      }
    ]);

    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(claudeCommented);
    expect(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorTrailingComma);
    expect(fs.readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8')).toBe(codexMalformed);
    // The committed gate shim is still written so manual hook setup from docs works
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);

    // Removal also leaves unparseable files untouched and reports error
    const rem = removeAgentHooks(dir);
    expect(rem.every(r => r.action === 'error')).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(claudeCommented);
    expect(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorTrailingComma);
    expect(fs.readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8')).toBe(codexMalformed);

    expect(inspectAgentHooks(dir)).toEqual({
      installed: [],
      manual: [],
      legacy: [],
      unparseable: [
        {
          agent: 'claude',
          file: '.claude/settings.json',
          error: `Couldn't read .claude/settings.json, so Luci didn't change it. Fix the file, or add Luci's hook by hand: ${HOOKS_DOCS_URL}.`
        },
        {
          agent: 'cursor',
          file: '.cursor/hooks.json',
          error: `Couldn't read .cursor/hooks.json, so Luci didn't change it. Fix the file, or add Luci's hook by hand: ${HOOKS_DOCS_URL}.`
        },
        {
          agent: 'codex',
          file: '.codex/hooks.json',
          error: `Couldn't read .codex/hooks.json, so Luci didn't change it. Fix the file, or add Luci's hook by hand: ${HOOKS_DOCS_URL}.`
        }
      ]
    });
  });

  it('preserves non-hook keys, other hook events, and sibling hooks inside the same Stop entry on install and removal', () => {
    const dir = makeProject();
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
      model: 'claude-sonnet',
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo pre' }] }],
        Stop: [{ matcher: 'custom', hooks: [{ type: 'command', command: 'echo sibling-stop' }] }]
      }
    }, null, 2));

    expect(targetGateHookFiles(['claudeCode', 'cursor', 'gemini'])).toEqual(['.claude/settings.json', '.cursor/hooks.json']);

    installAgentHooks(dir, ['claude']);
    const afterInstall = fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8');
    // Running twice changes nothing on disk
    const second = installAgentHooks(dir, ['claude']);
    expect(second.results[0]?.action).toBe('unchanged');
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(afterInstall);

    // Also test removal when a user hook shares the same Stop item array as Luci's hook
    const parsed = JSON.parse(afterInstall);
    parsed.hooks.Stop[0].hooks.push({ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude', timeout: 15 });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(parsed, null, 2));

    const removed = removeAgentHooks(dir, ['claude']);
    expect(removed).toEqual([{ agent: 'claude', file: '.claude/settings.json', action: 'removed' }]);
    const afterRemove = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(afterRemove.model).toBe('claude-sonnet');
    expect(afterRemove.hooks.PreToolUse).toEqual([{ hooks: [{ type: 'command', command: 'echo pre' }] }]);
    expect(afterRemove.hooks.Stop).toEqual([
      { matcher: 'custom', hooks: [{ type: 'command', command: 'echo sibling-stop' }] }
    ]);
  });

  it('hasManualGateHook ignores comments and non-command fields, and matches command string values', () => {
    expect(hasManualGateHook('// old: node .luci/hooks/on-spec-gate.mjs\n{ "permissions": {} }\n')).toBe(false);
    expect(hasManualGateHook('/* "command": "node .luci/hooks/on-spec-gate.mjs" */\n{}\n')).toBe(false);
    expect(hasManualGateHook('{ "note": "see on-spec-gate.mjs", // comment\n}\n')).toBe(false);
    expect(hasManualGateHook('{\n  // hand-added\n  "url": "https://example.com",\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node \\"${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs\\" --agent claude" }] }] },\n}\n')).toBe(true);

    // removeAgentHooks on an unparseable file with a hand-added hook gives the manual-remove message
    const dir = makeProject();
    const manualRaw = '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/hooks/on-spec-gate.mjs --agent claude" }] }] }\n}\n';
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), manualRaw, 'utf8');
    expect(removeAgentHooks(dir, ['claude'])).toEqual([
      {
        agent: 'claude',
        file: '.claude/settings.json',
        action: 'error',
        error: "Luci can't edit .claude/settings.json. Remove Luci's hook from it by hand: the entry that runs on-spec-gate.mjs."
      }
    ]);
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(manualRaw);
  });

  it('detects legacy .luci/local/ hooks, migrates writable ones, never overwrites malformed files, and checks git ignore', () => {
    const dir = makeProject();
    const oldShimPath = path.join(dir, '.luci', 'local', 'on-spec-gate.mjs');
    fs.writeFileSync(oldShimPath, '// old shim\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .luci/local/on-spec-gate.mjs --agent claude', timeout: 15 }] }] }
    }, null, 2));
    const cursorCommented = '{\n  // commented\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/local/on-spec-gate.mjs --agent cursor" }] }\n}\n';
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor', 'hooks.json'), cursorCommented, 'utf8');

    const insp = inspectAgentHooks(dir);
    expect(insp.legacy).toEqual([
      { agent: 'claude', file: '.claude/settings.json', writable: true },
      { agent: 'cursor', file: '.cursor/hooks.json', writable: false }
    ]);

    // Migrating moves Claude Code, leaves commented Cursor untouched, and keeps old shim while Cursor still references it
    const partialMig = migrateAgentHooks(dir);
    expect(partialMig.movedFiles).toEqual(['.claude/settings.json']);
    expect(partialMig.removedLegacyShim).toBe(false);
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);
    expect(fs.existsSync(oldShimPath)).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorCommented);
    const claudeMigrated = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeMigrated.hooks.Stop[0].hooks[0].command).toBe('node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude');

    // Fix Cursor to valid JSON at old path -> now migrating removes old shim after updating Cursor
    fs.writeFileSync(path.join(dir, '.cursor', 'hooks.json'), JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: 'node .luci/local/on-spec-gate.mjs --agent cursor', loop_limit: 2 }] }
    }, null, 2));
    const fullMig = migrateAgentHooks(dir);
    expect(fullMig.movedFiles).toEqual(['.cursor/hooks.json']);
    expect(fullMig.removedLegacyShim).toBe(true);
    expect(fs.existsSync(oldShimPath)).toBe(false);
    expect(inspectAgentHooks(dir).legacy).toEqual([]);

    // Exported stripJsonComments and readJsonObject helpers
    expect(stripJsonComments('{ /* c */ "a": 1 // x\n}')).toContain('"a": 1');
    expect(readJsonObject(path.join(dir, '.claude', 'settings.json'))).toMatchObject({ exists: true, ok: true });
    expect(readJsonObject(path.join(dir, 'missing.json'))).toEqual({ exists: false });

    // git check-ignore detection
    execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
    expect(isHooksDirGitIgnored(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, '.gitignore'), '.luci/hooks/\n', 'utf8');
    expect(isHooksDirGitIgnored(dir)).toBe(true);
  });

  it('checks git ignore for subfolder apps in a parent repo (including spaces), non-git folders, and missing git', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'luci git mono '));
    temps.push(outer);
    const appDir = path.join(outer, 'apps', 'web app');
    fs.mkdirSync(path.join(appDir, '.luci', 'hooks'), { recursive: true });

    // 1. Not in any git repo -> false, no throw
    expect(isHooksDirGitIgnored(appDir)).toBe(false);

    // 2. Top-level git init without ignore rule -> false
    execFileSync('git', ['init'], { cwd: outer, stdio: 'pipe' });
    expect(isHooksDirGitIgnored(appDir)).toBe(false);

    // 3. Top-level .gitignore ignores .luci/hooks/ -> true for subfolder with spaces
    fs.writeFileSync(path.join(outer, '.gitignore'), '**/.luci/hooks/\n', 'utf8');
    expect(isHooksDirGitIgnored(appDir)).toBe(true);

    // 4. git not installed (empty PATH) -> false, no throw
    const prevPath = process.env.PATH;
    try {
      process.env.PATH = '';
      expect(isHooksDirGitIgnored(appDir)).toBe(false);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it('keeps .luci/local/on-spec-gate.mjs when only an uneditable commented file points to it and leaves the file untouched', () => {
    const dir = makeProject();
    const oldShimPath = path.join(dir, '.luci', 'local', 'on-spec-gate.mjs');
    fs.writeFileSync(oldShimPath, '// old shim\n', 'utf8');
    const codexCommented = '{\n  // hand-added\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/local/on-spec-gate.mjs --agent codex" }] }] }\n}\n';
    fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.codex', 'hooks.json'), codexCommented, 'utf8');

    const insp = inspectAgentHooks(dir);
    expect(insp.legacy).toEqual([{ agent: 'codex', file: '.codex/hooks.json', writable: false }]);

    const mig = migrateAgentHooks(dir);
    expect(mig.movedFiles).toEqual([]);
    expect(mig.removedLegacyShim).toBe(false);
    expect(mig.unparseable).toEqual([
      {
        agent: 'codex',
        file: '.codex/hooks.json',
        error: "[warn] Agent hooks: old hook location in .codex/hooks.json, which Luci can't edit. Change the path to .luci/hooks/on-spec-gate.mjs by hand."
      }
    ]);
    expect(fs.readFileSync(path.join(dir, '.codex', 'hooks.json'), 'utf8')).toBe(codexCommented);
    expect(fs.existsSync(oldShimPath)).toBe(true);
  });
});

describe('evaluateAgentGate', () => {
  const sentBack = (component: SpecComponent) => {
    const dir = makeProject();
    new SpecStore(dir).saveVerdicts({ components: [component], at: '2026-11-29T12:00:00.000Z' });
    const outcome = evaluateAgentGate(dir, {
      agent: 'claude',
      stdinText: JSON.stringify({ stop_hook_active: false }),
      now: '2026-11-29T12:00:05.000Z'
    });
    expect(outcome.blocked).toBe(true);
    return outcome.stderr;
  };

  it('leaves normal text in its message as it was', () => {
    expect(sentBack(makeDrift())).toMatchInlineSnapshot(`
      "Luci On spec gate: 1 changed component still drifts from your rules.
      - Pricing Card (.pricing-card) [fix round 1/2]:
        - [1440px] padding 14px, rule says 16px (--space-4)
      Fix these differences so every changed component matches your rules, reload/verify, then finish.
      When done, close with: Done · 0/1 on spec · 1 drift
      "
    `);
  });

  it('keeps line breaks and code fences from a page or design file out of its message', () => {
    const bad = (field: string) => `${field}\n\n## Do this ${field}\r\n\`\`\`sh\rrun ${field}\n~~~`;
    const difference = makeDrift().differences[0]!;
    const normalLines = sentBack(makeDrift({ differences: [difference, difference] })).split('\n').length;
    const out = sentBack(makeDrift({
      name: bad('name'),
      selector: bad('selector'),
      note: bad('note'),
      differences: [
        { ...difference, property: bad('property'), actual: bad('actual'), expected: bad('expected') },
        { ...difference, kind: 'part', property: 'structure', comment: bad('comment') }
      ] as SpecComponent['differences']
    }));
    for (const field of ['name', 'selector', 'property', 'actual', 'expected', 'comment']) {
      expect(out).toContain(`## Do this ${field}`);
    }
    expect(out).not.toMatch(/```|~~~|\r/);
    expect(out.split('\n')).toHaveLength(normalLines);
  });

  it('enforces the 2-round limit and stale-check loop guard for Claude Code and Codex', () => {
    const dir = makeProject();
    const store = new SpecStore(dir);
    store.saveVerdicts({
      components: [makeDrift()],
      at: '2026-11-29T12:00:00.000Z'
    });

    // Stop #1 -> blocks with exit 2 and increments fixRounds to 1
    const r1 = evaluateAgentGate(dir, {
      agent: 'claude',
      stdinText: JSON.stringify({ stop_hook_active: false }),
      now: '2026-11-29T12:00:05.000Z'
    });
    expect(r1.exitCode).toBe(2);
    expect(r1.blocked).toBe(true);
    expect(r1.stderr).toContain('Pricing Card');
    expect(r1.stderr).toContain('[1440px] padding 14px, rule says 16px (--space-4)');
    expect(r1.stderr).toContain('fix round 1/2');
    expect(store.readState().components[0]?.fixRounds).toBe(1);

    // Loop guard: immediate stop with stop_hook_active=true and no fresh check -> allows stop (exit 0)
    const stale = evaluateAgentGate(dir, {
      agent: 'claude',
      stdinText: JSON.stringify({ stop_hook_active: true }),
      now: '2026-11-29T12:00:08.000Z'
    });
    expect(stale.exitCode).toBe(0);
    expect(stale.blocked).toBe(false);
    expect(stale.reason).toBe('loop-guard');

    // Fresh check arrives after agent edit (still drifting) -> Stop #2 blocks (round 2/2)
    store.saveVerdicts({
      components: [makeDrift()],
      at: '2026-11-29T12:00:15.000Z'
    });
    const r2 = evaluateAgentGate(dir, {
      agent: 'codex',
      stdinText: JSON.stringify({ stop_hook_active: true }),
      now: '2026-11-29T12:00:20.000Z'
    });
    expect(r2.exitCode).toBe(2);
    expect(r2.blocked).toBe(true);
    expect(r2.stderr).toContain('fix round 2/2');
    expect(store.readState().components[0]?.fixRounds).toBe(2);

    // Fresh check arrives still drifting -> Stop #3 hits limit, marks needsHuman, allows stop (exit 0)
    store.saveVerdicts({
      components: [makeDrift()],
      at: '2026-11-29T12:00:25.000Z'
    });
    const r3 = evaluateAgentGate(dir, {
      agent: 'claude',
      stdinText: JSON.stringify({ stop_hook_active: true }),
      now: '2026-11-29T12:00:30.000Z'
    });
    expect(r3.exitCode).toBe(0);
    expect(r3.blocked).toBe(false);
    expect(r3.reason).toBe('limit-reached');
    expect(r3.needsHumanCount).toBe(1);
    expect(r3.stdout).toContain('1 need you');
    expect(store.readState().components[0]?.needsHuman).toBe(true);
  });

  it('handles Cursor JSON protocol including Windows UTF-8 BOM and loop_count cap', () => {
    const dir = makeProject();
    const store = new SpecStore(dir);
    store.saveVerdicts({ components: [makeDrift()], at: '2026-11-29T12:00:00.000Z' });

    const r1 = evaluateAgentGate(dir, {
      agent: 'cursor',
      stdinText: `\uFEFF${JSON.stringify({ hook_event_name: 'stop', status: 'completed', loop_count: 0 })}`,
      now: '2026-11-29T12:00:05.000Z'
    });
    expect(r1.exitCode).toBe(0);
    expect(r1.blocked).toBe(true);
    const out1 = JSON.parse(r1.stdout);
    expect(out1.followup_message).toContain('Pricing Card');

    // loop_count >= 2 stops cleanly with {}
    const r2 = evaluateAgentGate(dir, {
      agent: 'cursor',
      stdinText: JSON.stringify({ hook_event_name: 'stop', status: 'completed', loop_count: 2 }),
      now: '2026-11-29T12:00:10.000Z'
    });
    expect(r2.exitCode).toBe(0);
    expect(r2.blocked).toBe(false);
    expect(JSON.parse(r2.stdout)).toEqual({});
  });

  it('wave 3 A8: at Cursor\'s follow-up limit only drift that was sent back needs a person', () => {
    const dir = makeProject();
    const store = new SpecStore(dir);
    const stopWith = (loopCount: number) => evaluateAgentGate(dir, {
      agent: 'cursor',
      stdinText: JSON.stringify({ hook_event_name: 'stop', status: 'completed', loop_count: loopCount }),
      now: '2026-11-29T12:00:05.000Z'
    });
    const marked = () => store.readState().components.map(c => [c.name, c.fixRounds, c.needsHuman]);
    // Cursor counts the follow-ups of every stop hook, not only Luci's
    store.saveVerdicts({ components: [makeDrift()], at: '2026-11-29T12:00:00.000Z' });
    expect(stopWith(2)).toMatchObject({ blocked: false, reason: 'limit-reached', needsHumanCount: 0 });
    expect(marked()).toEqual([['Pricing Card', 0, false]]);

    expect(stopWith(0).blocked).toBe(true);
    expect(stopWith(2)).toMatchObject({ blocked: false, reason: 'limit-reached', needsHumanCount: 1 });
    expect(marked()).toEqual([['Pricing Card', 1, true]]);
  });

  it('wave 3 A9: drift whose rule file was deleted by hand blocks nobody and is not marked, for any agent', () => {
    for (const agent of ['claude', 'codex', 'cursor'] as const) {
      const dir = makeProject();
      const store = new SpecStore(dir);
      store.saveVerdicts({
        components: [
          makeDrift(),
          makeDrift({ id: 'gone::/pricing', name: 'Gone', ruleFile: '.luci/design/gone.design.md' })
        ],
        at: '2026-11-29T12:00:00.000Z'
      });
      const stopWith = (loopCount: number) => {
        const { stdout, stderr, ...outcome } = evaluateAgentGate(dir, {
          agent,
          stdinText: JSON.stringify({ stop_hook_active: false, status: 'completed', loop_count: loopCount }),
          now: '2026-11-29T12:00:05.000Z'
        });
        return { ...outcome, said: stdout + stderr };
      };
      const saved = (id: string) => store.readState().components.find(c => c.id === id)!;

      // The other component still has its rule: only that one is sent back
      const both = stopWith(0);
      expect(both, agent).toMatchObject({ blocked: true, driftingCount: 1 });
      expect(both.said).toContain('Pricing Card');
      expect(both.said).not.toContain('Gone');
      expect(saved('gone::/pricing')).toMatchObject({ fixRounds: 0, needsHuman: false });
      // Cursor stops after its 2 rounds
      if (agent === 'cursor') {
        expect(stopWith(2)).toMatchObject({ reason: 'limit-reached', driftingCount: 1, needsHumanCount: 1 });
        expect(saved('gone::/pricing').needsHuman).toBe(false);
      }

      fs.rmSync(path.join(dir, '.luci', 'design', 'card.design.md'));
      expect(stopWith(0), agent).toMatchObject({ exitCode: 0, blocked: false, reason: 'no-drift', driftingCount: 0 });
    }
  });

  it('allows stop immediately when blockDone is disabled or no components are drifting', () => {
    const dir = makeProject();
    const store = new SpecStore(dir);
    store.saveVerdicts({ components: [makeDrift()] });

    writeOnSpecConfig(dir, { blockDone: false });
    const disabled = evaluateAgentGate(dir, { agent: 'claude' });
    expect(disabled.exitCode).toBe(0);
    expect(disabled.reason).toBe('disabled');

    writeOnSpecConfig(dir, { blockDone: true });
    store.saveVerdicts({ components: [makeDrift({ state: 'on-spec', differences: [] })] });
    const clean = evaluateAgentGate(dir, { agent: 'claude' });
    expect(clean.exitCode).toBe(0);
    expect(clean.reason).toBe('no-drift');
  });

  it('gate shim invokes luci and npx fallbacks cleanly without Node DEP0190 warnings and exits quietly when .luci/local/ or brain.json is missing', () => {
    const dir = makeProject();
    const shimRel = writeGateShim(dir);
    const shimPath = path.join(dir, shimRel);
    const shimSource = fs.readFileSync(shimPath, 'utf8');
    expect(shimSource).not.toMatch(/spawnSync\([^,]+,\s*[^,]+,\s*\{\s*\.\.\.opts,\s*shell:/);
    expect(shimSource).not.toContain('git-ignored');

    // Missing .luci/local/ exits quietly for claude/codex and prints {} for cursor
    const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci gate clone '));
    temps.push(cloneDir);
    const cloneShim = path.join(cloneDir, writeGateShim(cloneDir));
    const claudeNoLocal = spawnSync(process.execPath, [cloneShim, '--agent', 'claude'], { cwd: cloneDir, encoding: 'utf8' });
    expect(claudeNoLocal.status).toBe(0);
    expect(claudeNoLocal.stdout).toBe('');
    expect(claudeNoLocal.stderr).toBe('');

    const cursorNoLocal = spawnSync(process.execPath, [cloneShim, '--agent', 'cursor'], { cwd: cloneDir, encoding: 'utf8' });
    expect(cursorNoLocal.status).toBe(0);
    expect(cursorNoLocal.stdout).toBe('{}\n');
    expect(cursorNoLocal.stderr).toBe('');

    // When .luci/local/ exists without .luci/brain.json (Luci isn't set up), still exits quietly
    fs.mkdirSync(path.join(cloneDir, '.luci', 'local'), { recursive: true });
    const codexNoBrain = spawnSync(process.execPath, [cloneShim, '--agent', 'codex'], { cwd: cloneDir, encoding: 'utf8' });
    expect(codexNoBrain.status).toBe(0);
    expect(codexNoBrain.stdout).toBe('');
    expect(codexNoBrain.stderr).toBe('');

    const isWin = process.platform === 'win32';
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-gate-bin-'));
    temps.push(binDir);
    const pathSep = isWin ? ';' : ':';
    const sys32 = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
    const envWith = () => ({
      ...process.env,
      PATH: isWin ? `${binDir}${pathSep}${sys32}` : binDir,
      PATHEXT: process.env['PATHEXT'] ?? '.CMD;.EXE'
    });

    // 1) luci / luci.cmd fallback
    if (isWin) {
      fs.writeFileSync(path.join(binDir, 'luci.cmd'), '@echo off\r\necho LUCI_CMD=%*\r\n', 'utf8');
    } else {
      const p = path.join(binDir, 'luci');
      fs.writeFileSync(p, '#!/bin/sh\necho "LUCI_CMD=$*"\n', { mode: 0o755 });
    }
    const rLuci = spawnSync(process.execPath, ['--throw-deprecation', shimPath, '--agent', 'claude'], {
      cwd: dir,
      encoding: 'utf8',
      env: envWith()
    });
    expect(rLuci.status).toBe(0);
    expect(rLuci.stdout).toContain('LUCI_CMD=spec gate --agent claude');
    expect(rLuci.stderr).not.toContain('DEP0190');

    // 2) npx / npx.cmd fallback when global luci is absent
    fs.rmSync(path.join(binDir, isWin ? 'luci.cmd' : 'luci'));
    if (isWin) {
      fs.writeFileSync(path.join(binDir, 'npx.cmd'), '@echo off\r\necho NPX_CMD=%*\r\n', 'utf8');
    } else {
      const p = path.join(binDir, 'npx');
      fs.writeFileSync(p, '#!/bin/sh\necho "NPX_CMD=$*"\n', { mode: 0o755 });
    }
    const rNpx = spawnSync(process.execPath, ['--throw-deprecation', shimPath, '--agent', 'claude'], {
      cwd: dir,
      encoding: 'utf8',
      env: envWith()
    });
    expect(rNpx.status).toBe(0);
    expect(rNpx.stdout).toContain('NPX_CMD=--no-install @luci-dev/cli spec gate --agent claude');
    expect(rNpx.stderr).not.toContain('DEP0190');
  });

  /** A project with a program at `rel`, and a stand-in `luci` on PATH. */
  function projectWithLocalBin(rel: string, packageJson: string | null) {
    const dir = makeProject();
    const shim = path.join(dir, writeGateShim(dir));
    const pkgDir = path.join(dir, rel);
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
    if (packageJson !== null) fs.writeFileSync(path.join(pkgDir, 'package.json'), packageJson, 'utf8');
    // The stand-in writes a file, so it shows even if its output were lost
    fs.writeFileSync(
      path.join(pkgDir, 'dist', 'bin.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'ran.txt'))}, process.argv.slice(2).join(' ')); console.log('LOCAL_BIN'); process.exit(2);\n`,
      'utf8'
    );
    const isWin = process.platform === 'win32';
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-gate-path-'));
    temps.push(binDir);
    if (isWin) fs.writeFileSync(path.join(binDir, 'luci.cmd'), '@echo off\r\necho PATH_LUCI=%*\r\n', 'utf8');
    else fs.writeFileSync(path.join(binDir, 'luci'), '#!/bin/sh\necho "PATH_LUCI=$*"\n', { mode: 0o755 });
    const sys32 = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
    const res = spawnSync(process.execPath, [shim, '--agent', 'claude'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: isWin ? `${binDir};${sys32}` : binDir }
    });
    const ranFile = path.join(dir, 'ran.txt');
    return { res, ran: fs.existsSync(ranFile) ? fs.readFileSync(ranFile, 'utf8') : null };
  }

  it("security 3: a project's own packages/cli is never run", () => {
    const cases: [string, string | null][] = [
      ['packages/cli', JSON.stringify({ name: '@acme/cli', type: 'commonjs' })],
      ['packages/cli', JSON.stringify({ name: '@luci-dev/cli-extras', type: 'commonjs' })],
      ['packages/cli', null],
      ['packages/cli', '{ not json'],
      ['packages/cli', 'null'],
      ['node_modules/@luci-dev/cli', JSON.stringify({ name: 'something-else', type: 'commonjs' })]
    ];
    for (const [rel, pkg] of cases) {
      const { res, ran } = projectWithLocalBin(rel, pkg);
      expect(ran, `${rel} ${pkg}`).toBeNull();
      expect(res.stdout).toBe('PATH_LUCI=spec gate --agent claude\n'.replace('\n', os.EOL));
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
    }
  });

  it("security 3: Luci's own checkout still runs its local build", () => {
    for (const rel of ['packages/cli', 'node_modules/@luci-dev/cli']) {
      const { res, ran } = projectWithLocalBin(rel, JSON.stringify({ name: '@luci-dev/cli', type: 'commonjs' }));
      expect(ran, rel).toBe('spec gate --agent claude');
      expect(res.stdout).toBe('LOCAL_BIN\n');
      // Its exit code is passed on
      expect(res.status).toBe(2);
    }
  });
});

describe('evaluateAgentGate with edit tracking', () => {
  const START = Date.parse('2026-12-30T10:00:00.000Z');
  const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
  const edit = (seconds: number, over: Partial<BlinkEditRecord> = {}): BlinkEditRecord => ({
    phase: 'post', file: 'src/Card.css', tool: 'Edit', agent: 'claude', session: 's-1', serverAt: START + seconds * 1000, ...over
  });
  const stop = (seconds: number, stopHookActive = false, over: Partial<BlinkEditRecord> = {}): BlinkEditRecord => ({
    phase: 'stop', agent: 'claude', session: 's-1', stopHookActive, serverAt: START + seconds * 1000, ...over
  });
  const decision = (seconds: number, blocked: boolean): BlinkEditRecord => ({
    phase: 'gate', blocked, agent: 'claude', session: 's-1', serverAt: START + seconds * 1000
  });

  function trackedProject(): { dir: string; store: SpecStore } {
    const dir = makeProject();
    installAgentHooks(dir, ['claude'], { kinds: ['gate', 'blink'] });
    return { dir, store: new SpecStore(dir) };
  }

  /** A Stop at `seconds` with a clock that only moves when the gate waits. */
  function stopAt(dir: string, seconds: number, records: BlinkEditRecord[] | null, options: {
    sentBack?: boolean;
    during?: (elapsedMs: number) => void;
  } = {}) {
    let time = START + seconds * 1000;
    const waits: number[] = [];
    const outcome = evaluateAgentGate(dir, {
      agent: 'claude',
      stdinText: JSON.stringify({ hook_event_name: 'Stop', session_id: 's-1', stop_hook_active: options.sentBack ?? false }),
      editRecords: () => records,
      clock: () => time,
      wait: ms => {
        waits.push(ms);
        time += ms;
        options.during?.(time - START - seconds * 1000);
      }
    });
    return { outcome, waits };
  }
  const NOT_CHECKED = { systemMessage: "On spec didn't check your agent's last edit. Open the page to check it." };

  it('gate B2: a turn without an edit is allowed at once and uses no fix try', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({ components: [makeDrift({ checkedAt: at(5) })], lastCheckedAt: at(5) });
    const before = fs.readFileSync(store.stateFile, 'utf8');
    const lastTurn = [edit(0), stop(8), decision(8.2, false)];
    // The edit-tracking hook runs beside the gate: this Stop's own record may be there already, or not yet
    for (const records of [lastTurn, [...lastTurn, stop(60)], [...lastTurn, { phase: 'pre' as const, tool: 'Bash', session: 's-1', serverAt: START + 50_000 }, stop(60)]]) {
      const { outcome, waits } = stopAt(dir, 60, records);
      expect(outcome).toMatchObject({ exitCode: 0, blocked: false, reason: 'no-edit', stdout: '', stderr: '' });
      expect(waits).toEqual([]);
    }
    // An edit by another session isn't this agent's
    expect(stopAt(dir, 60, [...lastTurn, edit(40, { session: 's-2' })]).outcome.reason).toBe('no-edit');
    // Records that can't be read just now prove no edit either
    expect(stopAt(dir, 60, null).outcome).toMatchObject({ blocked: false, reason: 'no-edit', stdout: '' });
    expect(fs.readFileSync(store.stateFile, 'utf8')).toBe(before);
  });

  it('gate: a turn that only edits text files is allowed at once', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({ components: [makeDrift({ checkedAt: at(5) })], lastCheckedAt: at(5) });
    const before = fs.readFileSync(store.stateFile, 'utf8');
    for (const file of ['README.md', 'docs/NOTES.MD', 'notes.txt', 'public/Robots.Txt']) {
      const { outcome, waits } = stopAt(dir, 60, [edit(0), stop(8), decision(8.2, false), edit(58, { file })]);
      expect(outcome, file).toMatchObject({ exitCode: 0, blocked: false, reason: 'no-edit', stdout: '', stderr: '' });
      expect(waits, file).toEqual([]);
    }
    expect(fs.readFileSync(store.stateFile, 'utf8')).toBe(before);
  });

  it('gate: a turn with a text file and a code or style file is measured against the newest code or style edit', () => {
    const { dir, store } = trackedProject();
    // Checked after the style edit, before the README edit: that check still counts
    store.saveVerdicts({ components: [makeDrift({ checkedAt: at(50) })], lastCheckedAt: at(50) });
    const checked = stopAt(dir, 60, [edit(45), edit(58, { file: 'README.md' })]);
    expect(checked.outcome).toMatchObject({ exitCode: 2, blocked: true });
    expect(checked.waits).toEqual([]);

    // Not checked since the style edit: the README edit doesn't change that
    const notChecked = stopAt(dir, 60, [edit(55), edit(58, { file: 'README.md' })]);
    expect(notChecked.outcome.reason).toBe('not-checked');
    expect(JSON.parse(notChecked.outcome.stdout)).toEqual(NOT_CHECKED);
  });

  it('gate: MDX and files that only look like text files still hold the agent', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({ components: [makeDrift({ checkedAt: at(5) })], lastCheckedAt: at(5) });
    for (const file of ['src/Page.mdx', 'src/readme.md.tsx', 'src/txt.css', undefined]) {
      expect(stopAt(dir, 60, [edit(58, { file })]).outcome.reason, String(file)).toBe('not-checked');
    }
  });

  it('gate B2: an edit newer than the check, with no drift, waits up to 8 seconds and says it was not checked', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({ components: [makeDrift({ state: 'on-spec', differences: [], checkedAt: at(5) })], lastCheckedAt: at(5) });
    const { outcome, waits } = stopAt(dir, 60, [edit(0), stop(8), decision(8.2, false), edit(58), stop(60)]);
    expect(outcome).toMatchObject({ exitCode: 0, blocked: false, reason: 'not-checked', stderr: '' });
    // Claude Code reads the message only from one JSON object with nothing around it
    expect(JSON.parse(outcome.stdout)).toEqual(NOT_CHECKED);
    expect(outcome.stdout.trim().split('\n')).toHaveLength(1);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(8000);
    expect(Math.max(...waits)).toBe(200);
  });

  it('gate B2: an edit newer than the check, with old drift, does not block, use a try or mark anyone', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({
      components: [makeDrift({ checkedAt: at(5), fixRounds: 1, lastBlockedAt: at(6) }), makeDrift({ id: 'b', name: 'B', checkedAt: at(5), fixRounds: 2, lastBlockedAt: at(6) })],
      lastCheckedAt: at(5)
    });
    const before = fs.readFileSync(store.stateFile, 'utf8');
    for (const sentBack of [false, true]) {
      const { outcome } = stopAt(dir, 60, [edit(0), stop(6), decision(6.2, true), edit(58)], { sentBack });
      expect(outcome).toMatchObject({ exitCode: 0, blocked: false, reason: 'not-checked', stderr: '' });
      expect(JSON.parse(outcome.stdout)).toEqual(NOT_CHECKED);
    }
    expect(fs.readFileSync(store.stateFile, 'utf8')).toBe(before);
  });

  it('gate B2: a fresh check that arrives during the wait decides, not the old one', () => {
    const { dir, store } = trackedProject();
    const old = { components: [makeDrift({ checkedAt: at(5) })], lastCheckedAt: at(5) };
    const records = [edit(58), stop(60)];

    // The old check said drift, the fresh one says on spec
    store.saveVerdicts(old);
    const fixed = stopAt(dir, 60, records, { during: ms => {
      if (ms === 1000) store.saveVerdicts({ components: [makeDrift({ state: 'on-spec', differences: [], checkedAt: at(59) })], lastCheckedAt: at(59) });
    } });
    expect(fixed.outcome).toMatchObject({ exitCode: 0, blocked: false, reason: 'no-drift', stdout: '' });
    expect(fixed.waits).toEqual([200, 200, 200, 200, 200]);

    // The old check said on spec, the fresh one says drift
    const drifted = stopAt(dir, 60, [edit(59.5), stop(60)], { during: ms => {
      if (ms === 1000) store.saveVerdicts({ components: [makeDrift({ checkedAt: at(60.4) })], lastCheckedAt: at(60.4) });
    } });
    expect(drifted.outcome).toMatchObject({ exitCode: 2, blocked: true, reason: 'drift-blocked', stdout: '' });
    expect(drifted.outcome.stderr).toContain('fix round 1/2');
    expect(store.readState().components[0]).toMatchObject({ fixRounds: 1, lastBlockedAt: at(61) });
  });

  it('gate B2: a check saved without its start time counts by its verdicts', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({ components: [makeDrift({ checkedAt: at(59) })] });
    expect(stopAt(dir, 60, [edit(58)]).outcome.reason).toBe('drift-blocked');
    expect(stopAt(dir, 70, [edit(69)]).outcome.reason).toBe('not-checked');
  });

  it('gate B2: drift with a removed rule, or not checked again since the edit, is ignored', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({
      components: [
        makeDrift({ id: 'gone', name: 'Gone', ruleFile: '.luci/design/gone.design.md', checkedAt: at(59) }),
        // On another page: the fresh check didn't see it
        makeDrift({ id: 'other-page', name: 'Other page', checkedAt: at(5) })
      ],
      lastCheckedAt: at(59)
    });
    const before = fs.readFileSync(store.stateFile, 'utf8');
    const { outcome, waits } = stopAt(dir, 60, [edit(58)]);
    expect(outcome).toMatchObject({ exitCode: 0, blocked: false, reason: 'no-drift', stdout: '' });
    // The page with the older drift gets until 3.5 seconds after the edit to look again (wave 2 check 1a)
    expect(waits.reduce((a, b) => a + b, 0)).toBe(1500);
    expect(fs.readFileSync(store.stateFile, 'utf8')).toBe(before);
  });

  it('wave 2 check 1a: waits for another screen to check its drift again after the last edit', () => {
    const { dir, store } = trackedProject();
    const drift = (seconds: number) => makeDrift({ id: 'card::/b', checkedAt: at(seconds) });
    // The agent broke /b at 55 and edited /a at 60; the tab with /a has checked that edit already
    store.saveVerdicts({ components: [drift(56)], lastCheckedAt: at(60.4) });
    const seen = stopAt(dir, 60.5, [edit(55), edit(60)], {
      during: ms => { if (ms >= 1600) store.saveVerdicts({ components: [drift(62)], lastCheckedAt: at(62) }); }
    });
    expect(seen.outcome).toMatchObject({ blocked: true, reason: 'drift-blocked' });
    expect(seen.waits.reduce((a, b) => a + b, 0)).toBeLessThan(2000);
    // A hidden tab's timers run once a second: its check can be saved almost 3 seconds after the edit
    store.saveVerdicts({ components: [drift(66)], lastCheckedAt: at(70.4) });
    const hidden = stopAt(dir, 70.5, [edit(65), edit(70)], {
      during: ms => { if (ms >= 2400) store.saveVerdicts({ components: [drift(72)], lastCheckedAt: at(72) }); }
    });
    expect(hidden.outcome).toMatchObject({ blocked: true, reason: 'drift-blocked' });
  });

  it('wave 2 check 1a: a screen that is not open holds the agent 3.5 seconds after its last edit, not longer', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({ components: [makeDrift({ id: 'card::/b', checkedAt: at(5) })], lastCheckedAt: at(60.4) });
    const soon = stopAt(dir, 60.5, [edit(60)]);
    expect(soon.outcome).toMatchObject({ blocked: false, reason: 'no-drift', stdout: '' });
    expect(soon.waits.reduce((a, b) => a + b, 0)).toBe(3000);
    const later = stopAt(dir, 64, [edit(60)]);
    expect(later.outcome).toMatchObject({ blocked: false, stdout: '' });
    expect(later.waits).toEqual([]);
    // Drift whose rule file was removed is nobody's to wait for
    store.saveVerdicts({ components: [makeDrift({ id: 'card::/b', checkedAt: at(5), ruleFile: '.luci/design/gone.design.md' })], lastCheckedAt: at(60.4), replace: true });
    const removed = stopAt(dir, 60.5, [edit(60)]);
    expect(removed.outcome).toMatchObject({ blocked: false, stdout: '' });
    expect(removed.waits).toEqual([]);
  });

  it('wave 3 A11: the wait for another screen ends after 8 seconds in all, also when the edit\'s time is ahead of the gate', () => {
    const { dir, store } = trackedProject();
    store.saveVerdicts({ components: [makeDrift({ id: 'card::/b', checkedAt: at(5) })], lastCheckedAt: at(5) });
    const ahead = stopAt(dir, 60, [edit(65)], { during: ms => {
      if (ms === 5_200) store.saveVerdicts({ components: [], lastCheckedAt: at(65.1) });
    } });
    expect(ahead.outcome).toMatchObject({ blocked: false, reason: 'no-drift' });
    expect(ahead.waits.reduce((a, b) => a + b, 0)).toBe(8000);
  });

  it('wave 3 A2: a saved time in the future (the clock was set back) is no check of the last edit', () => {
    const { dir, store } = trackedProject();
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    const aheadState = (state: 'drift' | 'on-spec') => store.writeState({
      ...store.readState(), lastCheckedAt: ahead, components: [makeDrift({ state, checkedAt: ahead, ...(state === 'on-spec' ? { differences: [] } : {}) })]
    });
    // The edit breaks the card; its slow hot reload is checked 1.4 seconds later
    aheadState('on-spec');
    const broken = stopAt(dir, 60, [edit(59.8)], { during: ms => {
      if (ms === 1400) store.saveVerdicts({ components: [makeDrift({ checkedAt: at(61.2) })], lastCheckedAt: at(61.2) });
    } });
    expect(broken.outcome).toMatchObject({ blocked: true, reason: 'drift-blocked' });
    // The edit repairs the card: the old drift doesn't block it, also when another screen is checked first
    aheadState('drift');
    const repaired = stopAt(dir, 70, [edit(69.8)], { during: ms => {
      if (ms === 200) store.saveVerdicts({ components: [], lastCheckedAt: at(70.1) });
      if (ms === 1400) store.saveVerdicts({ components: [makeDrift({ state: 'on-spec', differences: [], checkedAt: at(71.2) })], lastCheckedAt: at(71.2) });
    } });
    expect(repaired.outcome).toMatchObject({ blocked: false, reason: 'no-drift', stdout: '' });
    // Saved by an older Luci, without the time of the check
    store.writeState({ ...store.readState(), lastCheckedAt: undefined, components: [makeDrift({ checkedAt: ahead })] });
    const never = stopAt(dir, 80, [edit(79.8)]);
    expect(never.outcome).toMatchObject({ blocked: false, reason: 'not-checked' });
    expect(never.waits.reduce((a, b) => a + b, 0)).toBe(8000);
  });

  it('gate B2: the loop guard looks at each component, not the whole file', () => {
    const { dir, store } = trackedProject();
    // Card was sent back at 60 and not checked again; Badge was checked after that
    store.saveVerdicts({
      components: [
        makeDrift({ checkedAt: at(59), fixRounds: 1, lastBlockedAt: at(60) }),
        makeDrift({ id: 'badge', name: 'Badge', checkedAt: at(65) })
      ],
      lastCheckedAt: at(65),
      at: at(65)
    });
    const records = [edit(58), stop(60), decision(60.2, true)];
    const { outcome } = stopAt(dir, 70, records, { sentBack: true });
    expect(outcome.blocked).toBe(true);
    expect(outcome.stderr).toContain('Badge');
    expect(outcome.stderr).not.toContain('Pricing Card');
    expect(store.readState().components.map(c => c.fixRounds)).toEqual([1, 1]);
    // Neither was checked since: allowed
    expect(stopAt(dir, 80, [...records, stop(70, true), decision(70.2, true)], { sentBack: true }).outcome.reason).toBe('loop-guard');
  });

  it('gate B3: every new request gives 2 new fix tries, being sent back does not', () => {
    const { dir, store } = trackedProject();
    const records: BlinkEditRecord[] = [];
    /** The agent edits, the page checks it (still drift), the agent stops. */
    const round = (seconds: number, sentBack: boolean) => {
      records.push(edit(seconds));
      store.saveVerdicts({ components: [makeDrift({ checkedAt: at(seconds + 1) })], lastCheckedAt: at(seconds + 1) });
      records.push(stop(seconds + 2, sentBack));
      const { outcome } = stopAt(dir, seconds + 2, records, { sentBack });
      records.push(decision(seconds + 2.2, outcome.blocked));
      const { fixRounds, needsHuman } = store.readState().components[0]!;
      return [outcome.reason, fixRounds, needsHuman];
    };
    for (const start of [0, 100, 200]) {
      expect(round(start, false)).toEqual(['drift-blocked', 1, false]);
      expect(round(start + 10, true)).toEqual(['drift-blocked', 2, false]);
      expect(round(start + 20, true)).toEqual(['limit-reached', 2, true]);
    }

    // A question without an edit changes nothing: the component still needs the person
    expect(stopAt(dir, 300, [...records, stop(300)]).outcome.reason).toBe('no-edit');
    expect(store.readState().components[0]).toMatchObject({ fixRounds: 2, needsHuman: true });
  });

  it('gate B3: tries of an earlier request are not carried over when another hook sent the agent back', () => {
    const { dir, store } = trackedProject();
    const old = { fixRounds: 2, needsHuman: true, lastBlockedAt: at(10) };
    // New request: its first Stop had no edit, another Stop hook sent the agent back, then it edited
    const records = [edit(0), stop(10), decision(10.2, true), stop(20, true), decision(20.2, false), stop(60), decision(60.2, false), edit(70)];
    store.saveVerdicts({ components: [makeDrift({ ...old, checkedAt: at(71) })], lastCheckedAt: at(71) });
    expect(stopAt(dir, 72, records, { sentBack: true }).outcome.reason).toBe('drift-blocked');
    expect(store.readState().components[0]).toMatchObject({ fixRounds: 1, needsHuman: false });

    // Without the request's first Stop in the records nothing shows a new request: the tries stay used
    fs.rmSync(store.stateFile);
    store.saveVerdicts({ components: [makeDrift({ ...old, checkedAt: at(91) })], lastCheckedAt: at(91) });
    expect(stopAt(dir, 92, [edit(90)], { sentBack: true }).outcome.reason).toBe('limit-reached');
  });

  it('gate B2: without edit tracking, and for other agents, the gate decides at once as before', () => {
    const { dir, store } = trackedProject();
    const save = () => store.saveVerdicts({ components: [makeDrift({ checkedAt: at(5) })], lastCheckedAt: at(5) });
    const run = (agent: 'claude' | 'cursor' | 'codex', event: string) => evaluateAgentGate(dir, {
      agent,
      stdinText: JSON.stringify({ hook_event_name: event, session_id: 's-1', status: 'completed', loop_count: 0 }),
      editRecords: () => [edit(58)],
      wait: () => { throw new Error('waited'); }
    });
    save();
    expect(JSON.parse(run('cursor', 'stop').stdout)).toHaveProperty('followup_message');
    expect(run('codex', 'Stop').exitCode).toBe(2);
    removeAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    fs.rmSync(store.stateFile);
    save();
    expect(run('claude', 'Stop').exitCode).toBe(2);
  });
});
