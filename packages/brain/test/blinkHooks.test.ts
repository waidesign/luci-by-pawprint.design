import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LAYOUT_VERSION } from '@luci-dev/format';
import {
  BLINK_POST_TOOL_MATCHER,
  BLINK_SHIM_REL,
  EDITED_FILES_REL,
  diagnose,
  hasManualGateHook,
  inspectAgentHooks,
  installAgentHooks,
  installedAgentHooks,
  isLuciGateCommand,
  listRemovableAgentHooks,
  readBlinkConfig,
  readJsonObject,
  removeAgentHooks,
  resolveBlinkHookFile,
  stripJsonComments,
  writeBlinkConfig,
  writeBlinkShim
} from '../src/index.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'claude-code-payloads'
);

const temps: string[] = [];

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-hooks-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, '.luci', 'local'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.luci', 'local', '.gitignore'), '*\n!.gitignore\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.luci', 'brain.json'), JSON.stringify({
    layout: LAYOUT_VERSION,
    generatedBy: 'luci',
    project: {
      name: 'demo',
      framework: 'react-vite',
      languages: ['TypeScript'],
      packageManager: 'pnpm',
      hasUi: true,
      uiLibraries: [],
      testing: ['vitest'],
      commands: { dev: null, build: null, test: null, lint: null, typecheck: null }
    },
    precedence: ['safety'],
    files: {}
  }, null, 2));
  return dir;
}

function replaceProjectRoot(value: unknown, root: string): unknown {
  if (typeof value === 'string') {
    return value
      .replaceAll('<PROJECT_ROOT>', root)
      .replaceAll('<TRANSCRIPT_PATH>', `${root}\\transcript.jsonl`)
      .replaceAll('<SCRATCHPAD_DIR>', `${root}\\scratch`);
  }
  if (Array.isArray(value)) return value.map(v => replaceProjectRoot(v, root));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = replaceProjectRoot(v, root);
    return out;
  }
  return value;
}

function loadPayload(file: string, root: string): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, file), 'utf8')) as Record<string, unknown>;
  return replaceProjectRoot(parsed, root) as Record<string, unknown>;
}

function runBlinkHook(dir: string, payload: unknown) {
  const shim = path.join(dir, BLINK_SHIM_REL);
  return spawnSync(process.execPath, [shim, '--agent', 'claude'], {
    cwd: dir,
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true
  });
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('blink-hook.mjs with real Claude Code payloads (v0.9 §3.4)', () => {
  it('never spawns luci or npx and exits 0 quietly when .luci/local/ is missing', () => {
    const dir = makeProject();
    writeBlinkShim(dir);
    const shimSource = fs.readFileSync(path.join(dir, BLINK_SHIM_REL), 'utf8');
    expect(shimSource).not.toMatch(/(?:^|[^.])\bluci\b|\bnpx\b|child_process/);

    fs.rmSync(path.join(dir, '.luci', 'local'), { recursive: true, force: true });
    const res = runBlinkHook(dir, loadPayload('post-tool-use-edit.json', dir));
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('');
    expect(fs.existsSync(path.join(dir, EDITED_FILES_REL))).toBe(false);
  });

  it('records Edit, Write, and NotebookEdit (from tool_input.notebook_path), ignores Read and PowerShell, and handles both drive-letter cases', () => {
    const dir = makeProject();
    writeBlinkShim(dir);

    const lowerRoot = /^[A-Za-z]:/.test(dir) ? dir[0]!.toLowerCase() + dir.slice(1) : dir;
    const upperRoot = /^[A-Za-z]:/.test(dir) ? dir[0]!.toUpperCase() + dir.slice(1) : dir;

    const editRes = runBlinkHook(dir, loadPayload('post-tool-use-edit.json', lowerRoot));
    expect(editRes.status).toBe(0);
    expect(editRes.stdout).toBe('');
    expect(editRes.stderr).toBe('');

    const writeRes = runBlinkHook(dir, loadPayload('post-tool-use-write.json', upperRoot));
    expect(writeRes.status).toBe(0);

    const nbRes = runBlinkHook(dir, loadPayload('post-tool-use-notebook-edit.json', lowerRoot));
    expect(nbRes.status).toBe(0);

    // Read and PowerShell payloads must append nothing
    const readRes = runBlinkHook(dir, loadPayload('post-tool-use-read.json', upperRoot));
    expect(readRes.status).toBe(0);
    const psRes = runBlinkHook(dir, loadPayload('post-tool-use-powershell.json', lowerRoot));
    expect(psRes.status).toBe(0);

    // Missing tool_input path must not fall back to tool_response
    const noInputPath = loadPayload('post-tool-use-edit.json', lowerRoot);
    delete (noInputPath['tool_input'] as Record<string, unknown>)['file_path'];
    expect(runBlinkHook(dir, noInputPath).status).toBe(0);

    // Path outside the project appends nothing
    const outsidePayload = loadPayload('post-tool-use-edit.json', 'e:\\somewhere-outside');
    expect(runBlinkHook(dir, outsidePayload).status).toBe(0);

    // Empty stdin, invalid JSON, and "<root>\..\x" traversal all exit 0 and append nothing
    const emptyRes = runBlinkHook(dir, '');
    expect(emptyRes.status).toBe(0);
    expect(emptyRes.stdout).toBe('');
    expect(emptyRes.stderr).toBe('');

    const badJsonRes = runBlinkHook(dir, '{not-json');
    expect(badJsonRes.status).toBe(0);
    expect(badJsonRes.stdout).toBe('');
    expect(badJsonRes.stderr).toBe('');

    const traversalPayload = loadPayload('post-tool-use-edit.json', dir);
    (traversalPayload['tool_input'] as Record<string, unknown>)['file_path'] = `${dir}\\..\\x`;
    const traversalRes = runBlinkHook(dir, traversalPayload);
    expect(traversalRes.status).toBe(0);
    expect(traversalRes.stdout).toBe('');
    expect(traversalRes.stderr).toBe('');

    const lines = fs.readFileSync(path.join(dir, EDITED_FILES_REL), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ file: 'src/Button.tsx', agent: 'claude', tool: 'Edit' });
    expect(typeof lines[0]!['serverAt']).toBe('number');
    expect(lines[1]).toMatchObject({ file: 'created.txt', agent: 'claude', tool: 'Write' });
    expect(lines[2]).toMatchObject({ file: 'notes.ipynb', agent: 'claude', tool: 'NotebookEdit' });

    // Explicit e:\ and E:\ roots parsed from real fixtures
    const eLowerEdit = loadPayload('post-tool-use-edit.json', 'e:\\blink-app');
    const eUpperNb = loadPayload('post-tool-use-notebook-edit.json', 'E:\\blink-app');
    const eLowerInput = (eLowerEdit['tool_input'] as Record<string, unknown>)['file_path'] as string;
    const eUpperInput = (eUpperNb['tool_input'] as Record<string, unknown>)['notebook_path'] as string;
    expect(resolveBlinkHookFile('E:\\blink-app', eLowerInput)).toBe('src/Button.tsx');
    expect(resolveBlinkHookFile('e:\\blink-app', eUpperInput)).toBe('notes.ipynb');
    expect(resolveBlinkHookFile('e:\\blink-app', 'E:\\other\\src\\Button.tsx')).toBeNull();
  });
});

describe('unified installAgentHooks / removeAgentHooks / inspectAgentHooks / diagnose for Blink + gate (v0.9 §3.4)', () => {
  it('installs PostToolUse alongside Stop in .claude/settings.json, preserves hand-added PostToolUse hooks, and removes cleanly', () => {
    const dir = makeProject();
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: {
        PostToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-post' }] }
        ]
      }
    }, null, 2));

    const res = installAgentHooks(dir, ['claude', 'cursor'], { kinds: ['gate', 'blink'] });
    expect(res.shims).toEqual(['.luci/hooks/on-spec-gate.mjs', '.luci/hooks/blink-hook.mjs']);
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'blink-hook.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);

    const claudeCfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeCfg.hooks.Stop).toHaveLength(1);
    expect(claudeCfg.hooks.PostToolUse).toHaveLength(2);
    expect(claudeCfg.hooks.PostToolUse[0]).toEqual({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'echo user-post' }]
    });
    expect(claudeCfg.hooks.PostToolUse[1]).toEqual({
      matcher: BLINK_POST_TOOL_MATCHER,
      hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude', timeout: 15 }]
    });

    // Idempotent re-install
    const again = installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(again.results[0]?.action).toBe('unchanged');

    // listRemovableAgentHooks lists both Stop and PostToolUse
    expect(listRemovableAgentHooks(dir)).toEqual([
      {
        agent: 'claude',
        file: '.claude/settings.json',
        event: 'Stop',
        command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude'
      },
      {
        agent: 'claude',
        file: '.claude/settings.json',
        event: 'PostToolUse',
        command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude'
      },
      {
        agent: 'cursor',
        file: '.cursor/hooks.json',
        event: 'stop',
        command: 'node .luci/hooks/on-spec-gate.mjs --agent cursor'
      }
    ]);

    // Removing only 'blink' keeps Stop and the hand-added PostToolUse hook
    const remBlink = removeAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(remBlink).toEqual([{ agent: 'claude', file: '.claude/settings.json', action: 'removed' }]);
    const afterBlinkRemove = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(afterBlinkRemove.hooks.Stop).toHaveLength(1);
    expect(afterBlinkRemove.hooks.PostToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-post' }] }
    ]);
    expect(installedAgentHooks(dir, { kinds: ['blink'] })).toEqual([]);
    expect(installedAgentHooks(dir, { kinds: ['gate'] })).toEqual(['claude', 'cursor']);

    // Removing all removes remaining Stop hooks and keeps user PostToolUse hook
    removeAgentHooks(dir);
    expect(installedAgentHooks(dir)).toEqual([]);
    const afterAllRemove = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(afterAllRemove.hooks.Stop).toBeUndefined();
    expect(afterAllRemove.hooks.PostToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-post' }] }
    ]);
  });

  it('never changes another PostToolUse entry matcher when Luci blink hook shares it; splits Luci hook into its own entry', () => {
    const dir = makeProject();
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'echo user-bash' },
              { type: 'command', command: 'node .luci/hooks/blink-hook.mjs --agent claude' }
            ]
          }
        ]
      }
    }, null, 2));

    const res = installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(res.results[0]?.action).toBe('updated');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    expect(cfg.hooks.PostToolUse).toEqual([
      {
        matcher: 'Bash',
        hooks: [{ type: 'command', command: 'echo user-bash' }]
      },
      {
        matcher: BLINK_POST_TOOL_MATCHER,
        hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude', timeout: 15 }]
      }
    ]);

    const again = installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(again.results[0]?.action).toBe('unchanged');
  });

  it('recognises blink-hook.mjs in commented settings files via inspectAgentHooks, hasManualGateHook, and isLuciGateCommand', () => {
    const commented = `{
  // hand-added edit tracking
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write|NotebookEdit",
        "hooks": [{ "type": "command", "command": "node \\"\${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs\\" --agent claude" }]
      }
    ]
  }
}
`;
    expect(stripJsonComments(commented)).not.toContain('hand-added');
    expect(hasManualGateHook(commented)).toBe(true);
    expect(hasManualGateHook(commented, { kinds: ['blink'] })).toBe(true);
    expect(hasManualGateHook(commented, { kinds: ['gate'] })).toBe(false);
    expect(isLuciGateCommand('node .luci/hooks/blink-hook.mjs --agent claude')).toBe(true);
    expect(isLuciGateCommand('node .luci/hooks/blink-hook.mjs --agent claude', { kinds: ['blink'] })).toBe(true);
    expect(isLuciGateCommand('node .luci/hooks/blink-hook.mjs --agent claude', { kinds: ['gate'] })).toBe(false);

    const dir = makeProject();
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), commented, 'utf8');
    expect(readJsonObject(path.join(dir, '.claude', 'settings.json'))).toMatchObject({ exists: true, ok: false });

    expect(inspectAgentHooks(dir)).toEqual({
      installed: ['claude'],
      manual: ['claude'],
      unparseable: [],
      legacy: []
    });
    expect(inspectAgentHooks(dir, { kinds: ['blink'] })).toEqual({
      installed: ['claude'],
      manual: ['claude'],
      unparseable: [],
      legacy: []
    });
    expect(inspectAgentHooks(dir, { kinds: ['gate'] })).toEqual({
      installed: [],
      manual: [],
      unparseable: [],
      legacy: []
    });

    // Installing over commented file does not overwrite it
    const res = installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(res.results[0]).toMatchObject({ agent: 'claude', action: 'unchanged', manual: true });
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(commented);
  });

  it('reads/writes blink.editTracking in brain.json and reports approved doctor lines + git check-ignore warning', async () => {
    const dir = makeProject();
    fs.writeFileSync(path.join(dir, '.luci', 'README.md'), '# Luci\n');
    fs.writeFileSync(path.join(dir, '.luci', 'context.md'), '# Context\n## Project Goal\nDemo\n');
    fs.writeFileSync(path.join(dir, '.luci', 'rules.md'), '# Rules\n');
    fs.writeFileSync(path.join(dir, '.luci', 'playbook.md'), '# Playbook\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '<!-- LUCI — CLAUDE CODE CONFIGURATION -->\n<!-- END LUCI -->\n');
    fs.writeFileSync(path.join(dir, '.cursorrules'), '<!-- LUCI — CURSOR CONFIGURATION -->\n<!-- END LUCI -->\n');

    expect(readBlinkConfig(dir)).toEqual({});
    expect(writeBlinkConfig(dir, { editTracking: true })).toEqual({ editTracking: true });
    expect(readBlinkConfig(dir)).toEqual({ editTracking: true });

    // Edit tracking on in settings but no hook in .claude/settings.json -> off line, no extra Fix line
    const offDiag = await diagnose(dir);
    expect(offDiag.checks).toEqual(expect.arrayContaining([
      { area: 'project', status: 'info', label: 'Edit tracking', detail: 'off (side effects not checked)' },
      { area: 'project', status: 'info', label: 'Edit tracking', detail: 'not available for Cursor, Copilot and Gemini CLI (side effects not checked)' }
    ]));

    // Install Claude Code edit tracking -> added by Luci + unsupported agents line
    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    const onDiag = await diagnose(dir);
    expect(onDiag.checks).toEqual(expect.arrayContaining([
      { area: 'project', status: 'ok', label: 'Edit tracking', detail: 'Claude Code (added by Luci)' },
      { area: 'project', status: 'info', label: 'Edit tracking', detail: 'not available for Cursor, Copilot and Gemini CLI (side effects not checked)' }
    ]));

    // Hand-added in commented settings -> added by hand
    fs.writeFileSync(
      path.join(dir, '.claude', 'settings.json'),
      '{\n  // hand-added\n  "hooks": { "PostToolUse": [{ "matcher": "Edit|Write|NotebookEdit", "hooks": [{ "type": "command", "command": "node .luci/hooks/blink-hook.mjs --agent claude" }] }] }\n}\n',
      'utf8'
    );
    const handDiag = await diagnose(dir);
    expect(handDiag.checks).toEqual(expect.arrayContaining([
      { area: 'project', status: 'ok', label: 'Edit tracking', detail: 'Claude Code (added by hand)' }
    ]));

    // Git ignoring .luci/hooks/ triggers approved warning
    execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
    fs.writeFileSync(path.join(dir, '.gitignore'), '.luci/hooks/\n', 'utf8');
    const ignoredDiag = await diagnose(dir);
    expect(ignoredDiag.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: 'warn',
        label: "Git ignores .luci/hooks/, so other copies won't run Luci's hooks. Stop ignoring it, or run luci doctor --remove-hooks."
      })
    ]));
  });

  it('diagnose omits "Edit tracking: off" on a Cursor-only project and shows only the unsupported-agents line', async () => {
    const dir = makeProject();
    fs.writeFileSync(path.join(dir, '.luci', 'README.md'), '# Luci\n');
    fs.writeFileSync(path.join(dir, '.luci', 'context.md'), '# Context\n## Project Goal\nDemo\n');
    fs.writeFileSync(path.join(dir, '.luci', 'rules.md'), '# Rules\n');
    fs.writeFileSync(path.join(dir, '.luci', 'playbook.md'), '# Playbook\n');
    fs.writeFileSync(path.join(dir, '.cursorrules'), '<!-- LUCI — CURSOR CONFIGURATION -->\n<!-- END LUCI -->\n');

    const diag = await diagnose(dir);
    const editChecks = diag.checks.filter(c => c.label === 'Edit tracking');
    expect(editChecks).toEqual([
      {
        area: 'project',
        status: 'info',
        label: 'Edit tracking',
        detail: 'not available for Cursor, Copilot and Gemini CLI (side effects not checked)'
      }
    ]);
  });
});
