import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LAYOUT_VERSION } from '@luci-dev/format';
import {
  BLINK_POST_TOOL_MATCHER,
  BLINK_PRE_TOOL_MATCHER,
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
  recordBlinkGateDecision,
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

function rootSeparator(root: string): string {
  return /^[A-Za-z]:/.test(root) ? '\\' : '/';
}

function replaceProjectRoot(value: unknown, root: string): unknown {
  if (typeof value === 'string') {
    const sep = rootSeparator(root);
    if (sep === '\\') {
      return value
        .replaceAll('<PROJECT_ROOT>', root)
        .replaceAll('<TRANSCRIPT_PATH>', `${root}\\transcript.jsonl`)
        .replaceAll('<SCRATCHPAD_DIR>', `${root}\\scratch`);
    }
    return value.replace(
      /(<PROJECT_ROOT>|<TRANSCRIPT_PATH>|<SCRATCHPAD_DIR>)((?:\\[^\s"']*)?)/g,
      (_match, placeholder: string, rest: string) => {
        const base =
          placeholder === '<PROJECT_ROOT>'
            ? root
            : placeholder === '<TRANSCRIPT_PATH>'
              ? `${root}${sep}transcript.jsonl`
              : `${root}${sep}scratch`;
        return base + rest.replaceAll('\\', sep);
      }
    );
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

function readRecords(dir: string): Record<string, unknown>[] {
  const file = path.join(dir, EDITED_FILES_REL);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
}

const BLINK_COMMAND = 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude';
const ALL_BLINK_ENTRIES = {
  PreToolUse: {
    matcher: BLINK_PRE_TOOL_MATCHER,
    hooks: [{ type: 'command', command: `${BLINK_COMMAND} --phase pre`, timeout: 5 }]
  },
  PostToolUse: {
    matcher: 'Edit|Write|NotebookEdit',
    hooks: [{ type: 'command', command: BLINK_COMMAND, timeout: 15 }]
  },
  Stop: { hooks: [{ type: 'command', command: `${BLINK_COMMAND} --phase stop`, timeout: 15 }] }
};

/** A hand-edited (commented) settings file holding the given edit-tracking commands. */
function commentedSettings(phases: readonly ('pre' | 'post' | 'stop')[]): string {
  const entry = (phase: 'pre' | 'post' | 'stop') => {
    const command = `node "\${CLAUDE_PROJECT_DIR}/.luci/hooks/blink-hook.mjs" --agent claude${phase === 'post' ? '' : ` --phase ${phase}`}`;
    return `    "${phase === 'pre' ? 'PreToolUse' : phase === 'post' ? 'PostToolUse' : 'Stop'}": [{ "hooks": [{ "type": "command", "command": ${JSON.stringify(command)} }] }]`;
  };
  return `{\n  // hand-added edit tracking\n  "hooks": {\n${phases.map(entry).join(',\n')}\n  }\n}\n`;
}

function runBlinkHook(dir: string, payload: unknown, phaseArgs: string[] = []) {
  const shim = path.join(dir, BLINK_SHIM_REL);
  return spawnSync(process.execPath, [shim, '--agent', 'claude', ...phaseArgs], {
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
    const sep = rootSeparator(dir);
    (traversalPayload['tool_input'] as Record<string, unknown>)['file_path'] = `${dir}${sep}..${sep}x`;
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

  it('records an edit when the project path goes through a symlink, and nothing when the path leaves the project', () => {
    const realDir = makeProject();
    writeBlinkShim(realDir);

    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-blink-link-'));
    temps.push(linkParent);
    const linkDir = path.join(linkParent, 'project');
    try {
      fs.symlinkSync(realDir, linkDir, 'junction');
    } catch (err) {
      console.warn(`OS could not make a link so the test stops here: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const payload = loadPayload('post-tool-use-edit.json', linkDir);
    payload['cwd'] = linkDir;
    const editRes = runBlinkHook(linkDir, payload);
    expect(editRes.status).toBe(0);
    expect(editRes.stdout).toBe('');
    expect(editRes.stderr).toBe('');

    (payload['tool_input'] as Record<string, unknown>)['file_path'] = path.join(linkDir, '..', 'outside.tsx');
    const outsideRes = runBlinkHook(linkDir, payload);
    expect(outsideRes.status).toBe(0);
    expect(outsideRes.stdout).toBe('');
    expect(outsideRes.stderr).toBe('');

    const records = readRecords(realDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ file: 'src/Button.tsx', agent: 'claude', tool: 'Edit' });
  });
});

describe('blink-hook.mjs phases: before an edit, after it, and at the end of the turn', () => {
  it('records the tool call and session before and after an edit, and the stop without a file; prints nothing', () => {
    const dir = makeProject();
    writeBlinkShim(dir);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'Button.tsx'), '// Button\n');
    fs.utimesSync(path.join(dir, 'src', 'Button.tsx'), 1_700_000_000, 1_700_000_000);

    const runs = [
      runBlinkHook(dir, loadPayload('pre-tool-use-edit.json', dir), ['--phase', 'pre']),
      runBlinkHook(dir, loadPayload('post-tool-use-edit.json', dir)),
      runBlinkHook(dir, loadPayload('pre-tool-use-notebook-edit.json', dir), ['--phase', 'pre']),
      runBlinkHook(dir, loadPayload('stop.json', dir), ['--phase', 'stop']),
      runBlinkHook(dir, loadPayload('stop-hook-active.json', dir), ['--phase', 'stop']),
      // Not recorded: a stop payload on an edit phase, an edit payload on the stop phase, an unknown phase
      runBlinkHook(dir, loadPayload('stop.json', dir), ['--phase', 'pre']),
      runBlinkHook(dir, loadPayload('pre-tool-use-edit.json', dir), ['--phase', 'stop']),
      runBlinkHook(dir, loadPayload('pre-tool-use-edit.json', dir), ['--phase', 'other']),
      runBlinkHook(dir, '{not-json', ['--phase', 'stop'])
    ];
    for (const res of runs) {
      // Exit 2 on a Stop hook would send the agent back to work
      expect(res.status).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
    }

    const records = readRecords(dir);
    expect(records).toHaveLength(5);
    const pre = loadPayload('pre-tool-use-edit.json', dir);
    expect(records[0]).toMatchObject({
      phase: 'pre', file: 'src/Button.tsx', tool: 'Edit', toolUseId: pre['tool_use_id'], session: pre['session_id']
    });
    const post = loadPayload('post-tool-use-edit.json', dir);
    expect(records[1]).toMatchObject({
      phase: 'post', file: 'src/Button.tsx', toolUseId: post['tool_use_id'], session: post['session_id']
    });
    // When the file was written: a hot reload after it shows the edit, also one before this record
    expect(records[1]!['writtenAt']).toBe(1_700_000_000_000);
    for (const i of [0, 2, 3, 4]) expect(records[i]).not.toHaveProperty('writtenAt');
    // A file time later than the record says nothing about when it was written
    const later = Math.floor(Date.now() / 1000) + 3_600;
    fs.utimesSync(path.join(dir, 'src', 'Button.tsx'), later, later);
    expect(runBlinkHook(dir, loadPayload('post-tool-use-edit.json', dir)).status).toBe(0);
    expect(readRecords(dir).at(-1)).toMatchObject({ phase: 'post', file: 'src/Button.tsx' });
    expect(readRecords(dir).at(-1)).not.toHaveProperty('writtenAt');
    expect(records[2]).toMatchObject({ phase: 'pre', file: 'notes.ipynb', tool: 'NotebookEdit' });
    expect(records[3]).toEqual({
      phase: 'stop', serverAt: expect.any(Number), agent: 'claude', session: pre['session_id'], stopHookActive: false
    });
    expect(records[4]).toMatchObject({ phase: 'stop', stopHookActive: true });
  });

  it('records PowerShell and Bash PreToolUse as shell evidence without storing tool_input.command or tool_input.description, and ignores them on PostToolUse', () => {
    const dir = makeProject();
    writeBlinkShim(dir);

    const psPre = loadPayload('pre-tool-use-powershell.json', dir);
    psPre['session_id'] = 'sess-ps-1';
    psPre['tool_use_id'] = 'toolu_ps_1';
    psPre['tool_input'] = {
      command: 'Set-Content -Path src/Card.css -Value "secret_cmd_marker"',
      description: 'secret_desc_marker'
    };

    const bashPre = {
      ...psPre,
      session_id: 'sess-bash-1',
      tool_use_id: 'toolu_bash_1',
      tool_name: 'Bash',
      tool_input: {
        command: 'echo bash_cmd_marker > src/Card.css',
        description: 'bash_desc_marker'
      }
    };

    const psPost = loadPayload('post-tool-use-powershell.json', dir);
    const bashPost = { ...psPost, tool_name: 'Bash' };
    const sep = rootSeparator(dir);
    const readPre = { ...psPre, tool_name: 'Read', tool_input: { file_path: `${dir}${sep}src${sep}Card.css` } };

    for (const res of [
      runBlinkHook(dir, psPre, ['--phase', 'pre']),
      runBlinkHook(dir, bashPre, ['--phase', 'pre']),
      runBlinkHook(dir, psPost),
      runBlinkHook(dir, bashPost),
      runBlinkHook(dir, readPre, ['--phase', 'pre'])
    ]) {
      expect(res.status).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
    }

    const raw = fs.readFileSync(path.join(dir, EDITED_FILES_REL), 'utf8');
    expect(raw).not.toContain('secret_cmd_marker');
    expect(raw).not.toContain('secret_desc_marker');
    expect(raw).not.toContain('bash_cmd_marker');
    expect(raw).not.toContain('bash_desc_marker');
    expect(raw).not.toContain('toolu_ps_1');
    expect(raw).not.toContain('toolu_bash_1');

    const records = readRecords(dir);
    expect(records).toHaveLength(2);
    expect(Object.keys(records[0]!).sort()).toEqual(['agent', 'phase', 'serverAt', 'session', 'tool']);
    expect(records[0]).toEqual({
      phase: 'pre',
      serverAt: expect.any(Number),
      agent: 'claude',
      tool: 'PowerShell',
      session: 'sess-ps-1'
    });
    expect(records[1]).toEqual({
      phase: 'pre',
      serverAt: expect.any(Number),
      agent: 'claude',
      tool: 'Bash',
      session: 'sess-bash-1'
    });
  });

  it('replays real sessions: a denial and an Esc leave a before-edit record and no stop; a send-back ends in a stop that was sent back', () => {
    const replay = (events: Record<string, unknown>[]) => {
      const dir = makeProject();
      writeBlinkShim(dir);
      for (const raw of events) {
        const payload = replaceProjectRoot(raw, dir) as Record<string, unknown>;
        const event = payload['hook_event_name'];
        const phase = event === 'PreToolUse' ? ['--phase', 'pre'] : event === 'Stop' ? ['--phase', 'stop'] : [];
        const res = runBlinkHook(dir, payload, phase);
        expect(res.status).toBe(0);
        expect(res.stdout).toBe('');
      }
      return readRecords(dir).map(r => `${String(r['phase'])}${r['stopHookActive'] === true ? ' (sent back)' : ''}`);
    };
    const session = (name: string) => fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

    expect(replay([JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'pre-tool-use-edit-denied-interactive.json'), 'utf8'))])).toEqual(['pre']);
    expect(replay(session('all-events-esc-then-continue.jsonl'))).toEqual(['pre', 'post', 'pre', 'post', 'pre', 'post', 'stop']);
    expect(replay(session('all-events-gate-send-back.jsonl'))).toEqual(['pre', 'post', 'stop', 'pre', 'post', 'stop (sent back)']);
  });

  it('records the On spec gate\'s decision on a Stop only while edit tracking is installed', () => {
    const dir = makeProject();
    const stdinText = JSON.stringify(loadPayload('stop.json', dir));
    expect(recordBlinkGateDecision(dir, { stdinText, blocked: true })).toBe(false);

    installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(recordBlinkGateDecision(dir, { stdinText: '', blocked: false })).toBe(false);
    expect(recordBlinkGateDecision(dir, { stdinText, blocked: true, now: () => 42 })).toBe(true);
    expect(readRecords(dir)).toEqual([
      { phase: 'gate', blocked: true, serverAt: 42, agent: 'claude', session: loadPayload('stop.json', dir)['session_id'] }
    ]);
  });
});

describe('unified installAgentHooks / removeAgentHooks / inspectAgentHooks / diagnose for Blink + gate (v0.9 §3.4)', () => {
  it('treats edit tracking with a missing hook as off, and installing adds it without touching the rest', async () => {
    const dir = makeProject();
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    const settings = path.join(dir, '.claude', 'settings.json');
    const postOnly = { hooks: { PostToolUse: [ALL_BLINK_ENTRIES.PostToolUse] } };
    fs.writeFileSync(settings, `${JSON.stringify(postOnly, null, 2)}\n`);

    expect(installedAgentHooks(dir, { kinds: ['blink'] })).toEqual([]);
    expect(listRemovableAgentHooks(dir).map(h => h.event)).toEqual(['PostToolUse']);

    expect(installAgentHooks(dir, ['claude'], { kinds: ['blink'] }).results[0]?.action).toBe('updated');
    expect(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks).toEqual({
      PostToolUse: [ALL_BLINK_ENTRIES.PostToolUse],
      PreToolUse: [ALL_BLINK_ENTRIES.PreToolUse],
      Stop: [ALL_BLINK_ENTRIES.Stop]
    });
    expect(installedAgentHooks(dir, { kinds: ['blink'] })).toEqual(['claude']);

    // The gate keeps its own Stop entry, and removing it leaves edit tracking's
    installAgentHooks(dir, ['claude'], { kinds: ['gate'] });
    const both = JSON.parse(fs.readFileSync(settings, 'utf8'));
    expect(both.hooks.Stop).toHaveLength(2);
    expect(both.hooks.Stop[0]).toEqual(ALL_BLINK_ENTRIES.Stop);
    removeAgentHooks(dir, ['claude'], { kinds: ['gate'] });
    expect(JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.Stop).toEqual([ALL_BLINK_ENTRIES.Stop]);
  });

  it('installs the edit-tracking hooks alongside the gate in .claude/settings.json, preserves hand-added hooks, and removes cleanly', () => {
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
    expect(claudeCfg.hooks.Stop).toHaveLength(2);
    expect(claudeCfg.hooks.Stop[1]).toEqual(ALL_BLINK_ENTRIES.Stop);
    expect(claudeCfg.hooks.PreToolUse).toEqual([ALL_BLINK_ENTRIES.PreToolUse]);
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

    // listRemovableAgentHooks lists the gate's Stop and all three edit-tracking hooks
    expect(listRemovableAgentHooks(dir)).toEqual([
      {
        agent: 'claude',
        file: '.claude/settings.json',
        event: 'Stop',
        command: 'node "${CLAUDE_PROJECT_DIR}/.luci/hooks/on-spec-gate.mjs" --agent claude'
      },
      { agent: 'claude', file: '.claude/settings.json', event: 'PreToolUse', command: `${BLINK_COMMAND} --phase pre` },
      { agent: 'claude', file: '.claude/settings.json', event: 'PostToolUse', command: BLINK_COMMAND },
      { agent: 'claude', file: '.claude/settings.json', event: 'Stop', command: `${BLINK_COMMAND} --phase stop` },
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
    expect(afterBlinkRemove.hooks.PreToolUse).toBeUndefined();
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

  it('upgrades an old PreToolUse matcher without duplicating hooks, stays recognised by diagnose, and removes cleanly', async () => {
    const dir = makeProject();
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    const settingsPath = path.join(dir, '.claude', 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Edit|Write|NotebookEdit', hooks: [{ type: 'command', command: `${BLINK_COMMAND} --phase pre`, timeout: 5 }] }
        ],
        PostToolUse: [ALL_BLINK_ENTRIES.PostToolUse],
        Stop: [ALL_BLINK_ENTRIES.Stop]
      }
    }, null, 2));

    expect(BLINK_PRE_TOOL_MATCHER).toBe('Edit|Write|NotebookEdit|Bash|PowerShell');
    expect(BLINK_POST_TOOL_MATCHER).toBe('Edit|Write|NotebookEdit');

    // Before re-running installAgentHooks, diagnose still reports edit tracking as installed
    const diagBefore = await diagnose(dir);
    expect(diagBefore.checks).toEqual(expect.arrayContaining([
      { area: 'project', status: 'ok', label: 'Edit tracking', detail: 'Claude Code (added by Luci)' }
    ]));

    const res = installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(res.results[0]?.action).toBe('updated');
    const cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(cfg.hooks.PreToolUse).toEqual([ALL_BLINK_ENTRIES.PreToolUse]);
    expect(cfg.hooks.PostToolUse).toEqual([ALL_BLINK_ENTRIES.PostToolUse]);
    expect(cfg.hooks.Stop).toEqual([ALL_BLINK_ENTRIES.Stop]);

    const diag = await diagnose(dir);
    expect(diag.checks).toEqual(expect.arrayContaining([
      { area: 'project', status: 'ok', label: 'Edit tracking', detail: 'Claude Code (added by Luci)' }
    ]));

    expect(removeAgentHooks(dir, ['claude'], { kinds: ['blink'] })).toEqual([
      { agent: 'claude', file: '.claude/settings.json', action: 'removed' }
    ]);
    expect(installedAgentHooks(dir, { kinds: ['blink'] })).toEqual([]);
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
    const commented = commentedSettings(['pre', 'post', 'stop']);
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

    // Hand-added with only some of the hooks: not installed, and Luci says it couldn't add the rest
    const partial = commentedSettings(['post']);
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), partial, 'utf8');
    expect(installedAgentHooks(dir, { kinds: ['blink'] })).toEqual([]);
    expect(inspectAgentHooks(dir, { kinds: ['blink'] }).unparseable).toEqual([]);
    expect(hasManualGateHook(partial, { kinds: ['blink'] })).toBe(true);
    const partialRes = installAgentHooks(dir, ['claude'], { kinds: ['blink'] });
    expect(partialRes.results[0]).toMatchObject({ action: 'error', error: expect.stringContaining("Couldn't read .claude/settings.json") });
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(partial);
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
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), commentedSettings(['pre', 'post', 'stop']), 'utf8');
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
