import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { SpecStore } from '@luci-dev/brain';
import type { SpecComponent } from '@luci-dev/format/capture';
import { tempDir, tempProject } from './helpers.js';

const CLI = fileURLToPath(new URL('..', import.meta.url));

// The commands Claude Code runs, from the settings `luci init --hooks` writes, with the real hook scripts and CLI
it('wave 2 check: the Stop hook gets the edits the edit hooks recorded', { timeout: 90_000 }, () => {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, 'node_modules', '@luci-dev'), { recursive: true });
  fs.symlinkSync(CLI, path.join(dir, 'node_modules', '@luci-dev', 'cli'), 'junction');
  const env = { ...process.env, LUCI_HOME: tempDir('luci-hook-home-'), CLAUDE_PROJECT_DIR: dir };
  const init = spawnSync(process.execPath, [path.join(CLI, 'dist', 'bin.js'), 'init', '--yes', '--hooks'], { cwd: dir, encoding: 'utf8', env });
  expect(init.status, init.stderr).toBe(0);

  const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  /** Runs every Luci hook of one event and returns the On spec one's answer. */
  const hook = (event: string, input: object) => {
    const commands = settings.hooks[event]!.flatMap(h => h.hooks.map(c => c.command.replaceAll('${CLAUDE_PROJECT_DIR}', dir)));
    expect(commands.length).toBeGreaterThan(0);
    const results = commands.map(command => ({
      command,
      ...spawnSync(command, { cwd: dir, shell: true, encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: event, session_id: 's-1', cwd: dir, ...input }) })
    }));
    return results.find(r => r.command.includes('on-spec-gate.mjs')) ?? results[0]!;
  };
  const save = (checkedAt: string) => new SpecStore(dir).saveVerdicts({ components: [{ ...drift, checkedAt }], lastCheckedAt: checkedAt });
  const drift: SpecComponent = {
    id: '.card::/', name: 'Pricing Card', selector: '.card', page: 'http://127.0.0.1:3000/',
    ruleFile: '.luci/design/card.design.md', state: 'drift', checkedAt: new Date().toISOString(),
    widthsChecked: [1440], matches: 4, fixRounds: 0, needsHuman: false,
    differences: [{
      kind: 'style', part: 'container', property: 'padding', expected: '16px', actual: '12px',
      comment: 'padding 12px, rule says 16px', priority: 'medium'
    }]
  };
  fs.mkdirSync(path.join(dir, '.luci', 'design'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.luci', 'design', 'card.design.md'), '# Card\n');
  fs.writeFileSync(path.join(dir, 'card.css'), '.card { padding: 16px }\n');

  // A turn that only talked: the drift is not this turn's. Without the edits the hook would send the agent back here
  save(new Date().toISOString());
  const talked = hook('Stop', { stop_hook_active: false });
  expect([talked.status, talked.stdout, talked.stderr]).toEqual([0, '', '']);

  // A turn that edited, with a check after the edit
  const edit = { tool_name: 'Edit', tool_use_id: 't-1', tool_input: { file_path: path.join(dir, 'card.css'), old_string: '16px', new_string: '12px' } };
  hook('PreToolUse', edit);
  fs.writeFileSync(path.join(dir, 'card.css'), '.card { padding: 12px }\n');
  hook('PostToolUse', { ...edit, tool_response: {} });
  save(new Date().toISOString());
  const edited = hook('Stop', { stop_hook_active: false });
  expect(edited.status).toBe(2);
  expect(edited.stderr).toContain('Pricing Card');
});
