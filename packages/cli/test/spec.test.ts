import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SpecStore, installedAgentHooks, readOnSpecConfig } from '@luci-dev/brain';
import { run } from '../src/index.js';
import { fakeContext, tempProject } from './helpers.js';

const origHome = process.env['LUCI_HOME'];
const extraTemps: string[] = [];

afterEach(() => {
  if (origHome === undefined) delete process.env['LUCI_HOME'];
  else process.env['LUCI_HOME'] = origHome;
  while (extraTemps.length) fs.rmSync(extraTemps.pop()!, { recursive: true, force: true });
});

describe('luci spec', () => {
  it('prints status, markdown Spec report, and writes --out file', async () => {
    const dir = tempProject();
    await run(['init', '--yes'], fakeContext(dir).ctx);

    new SpecStore(dir).saveVerdicts({
      components: [
        {
          id: '.btn::/',
          name: 'Primary Button',
          selector: '.btn',
          page: 'http://127.0.0.1:3000/',
          ruleFile: '.luci/design/btn.design.md',
          state: 'on-spec',
          checkedAt: '2026-11-29T12:00:00.000Z',
          widthsChecked: [375, 1440],
          matches: 10,
          differences: [],
          fixRounds: 0,
          needsHuman: false
        }
      ]
    });

    const st = fakeContext(dir);
    expect(await run(['spec', 'status'], st.ctx)).toBe(0);
    expect(st.text()).toContain('1/1 on spec');
    expect(st.text()).toContain('hooks: none');
    expect(st.text()).not.toContain('Enforced in Claude Code, best effort elsewhere.');

    const rep = fakeContext(dir);
    expect(await run(['spec', 'report'], rep.ctx)).toBe(0);
    expect(rep.text()).toContain('# Spec report');
    expect(rep.text()).toContain('Matches your rules');

    const outPath = path.join(dir, 'out', 'report.md');
    const outRes = fakeContext(dir);
    expect(await run(['spec', 'report', '--out', outPath], outRes.ctx)).toBe(0);
    expect(fs.existsSync(outPath)).toBe(true);
    expect(fs.readFileSync(outPath, 'utf8')).toContain('# Spec report');
  });

  it('wave 3 A8: asking for the gate state yourself counts no fix round, a stopping agent does', async () => {
    const dir = tempProject();
    await run(['init', '--yes'], fakeContext(dir).ctx);
    fs.mkdirSync(path.join(dir, '.luci', 'design'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.luci', 'design', 'card.design.md'), '# Card\n');
    const store = new SpecStore(dir);
    store.saveVerdicts({
      components: [{
        id: '.card::/', name: 'Pricing Card', selector: '.card', page: 'http://127.0.0.1:3000/', ruleFile: '.luci/design/card.design.md',
        state: 'drift', checkedAt: '2026-11-29T12:00:00.000Z', widthsChecked: [1440], matches: 1,
        differences: [{ kind: 'style', part: 'container', property: 'padding', expected: '16px', actual: '12px', comment: 'container — padding: 12px, spec 16px', priority: 'medium' }],
        fixRounds: 0, needsHuman: false
      }]
    });
    await run(['spec', 'gate', '--on'], fakeContext(dir).ctx);
    const saved = () => fs.readFileSync(store.stateFile, 'utf8');
    const before = saved();
    const asked: string[] = [];
    for (let n = 0; n < 3; n++) {
      const direct = fakeContext(dir);
      expect(await run(['spec', 'gate'], direct.ctx)).toBe(2);
      asked.push(`${direct.text()}\n${direct.errors()}`);
    }
    expect(asked[0]).toContain('Pricing Card');
    expect(asked[2]).toBe(asked[0]);
    expect(saved()).toBe(before);

    const stop = fakeContext(dir);
    stop.ctx.stdinText = JSON.stringify({ stop_hook_active: false });
    expect(await run(['spec', 'gate', '--agent', 'claude'], stop.ctx)).toBe(2);
    expect(store.readState().components[0]).toMatchObject({ fixRounds: 1, needsHuman: false });
  });

  it('toggles, installs, removes, and executes the agent gate', async () => {
    const dir = tempProject();
    await run(['init', '--yes'], fakeContext(dir).ctx);
    expect(installedAgentHooks(dir)).toEqual([]);
    await run(['init', '--yes', '--hooks'], fakeContext(dir).ctx);
    expect(installedAgentHooks(dir)).toEqual(['claude', 'cursor']);
    const stInstalled = fakeContext(dir);
    expect(await run(['spec', 'status'], stInstalled.ctx)).toBe(0);
    expect(stInstalled.text()).toContain('hooks: Claude Code, Cursor');
    expect(stInstalled.text()).toContain('Enforced in Claude Code, best effort elsewhere.');

    new SpecStore(dir).saveVerdicts({
      components: [
        {
          id: '.card::/',
          name: 'Pricing Card',
          selector: '.card',
          page: 'http://127.0.0.1:3000/',
          ruleFile: '.luci/design/card.design.md',
          state: 'drift',
          checkedAt: '2026-11-29T12:00:00.000Z',
          widthsChecked: [1440],
          matches: 4,
          differences: [{
            kind: 'style',
            part: 'container',
            property: 'padding',
            expected: '16px',
            actual: '12px',
            comment: 'padding 12px, rule says 16px',
            priority: 'medium'
          }],
          fixRounds: 0,
          needsHuman: false
        }
      ],
      at: '2026-11-29T12:00:00.000Z'
    });

    // With edit tracking installed, the gate asks for the rule file and an edit older than the check
    const editedFiles = path.join(dir, '.luci', 'local', 'edited-files.jsonl');
    fs.mkdirSync(path.join(dir, '.luci', 'design'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.luci', 'design', 'card.design.md'), '# Card\n');
    fs.writeFileSync(editedFiles, `${JSON.stringify({
      phase: 'post', file: 'src/Card.css', serverAt: Date.parse('2026-11-29T11:59:00.000Z'), agent: 'claude', tool: 'Edit', session: 's-1'
    })}\n`);

    // Gate blocks Claude Code with exit code 2 and stderr drift list
    const gate = fakeContext(dir);
    gate.ctx.stdinText = JSON.stringify({ hook_event_name: 'Stop', session_id: 's-1', stop_hook_active: false });
    expect(await run(['spec', 'gate', '--agent', 'claude'], gate.ctx)).toBe(2);
    expect(gate.errors()).toContain('Pricing Card');
    // With edit tracking installed, Blink learns the agent was sent back to keep working
    expect(JSON.parse(fs.readFileSync(editedFiles, 'utf8').trim().split('\n').at(-1)!)).toMatchObject({
      phase: 'gate', blocked: true, agent: 'claude', session: 's-1'
    });

    // Turning gate off makes it exit 0 (supports both `spec off` shorthand and `spec gate --off`)
    expect(await run(['spec', 'off'], fakeContext(dir).ctx)).toBe(0);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);
    const gateOff = fakeContext(dir);
    gateOff.ctx.stdinText = '';
    expect(await run(['spec', 'gate', '--agent', 'claude'], gateOff.ctx)).toBe(0);
    // Running `luci spec gate` directly without --agent prints human-readable status instead of silence
    const gateCliOff = fakeContext(dir);
    gateCliOff.ctx.stdinText = '';
    expect(await run(['spec', 'gate'], gateCliOff.ctx)).toBe(0);
    expect(gateCliOff.text()).toContain('On spec gate: off');
    expect(gateCliOff.text()).toContain('Allowed');

    // Turning back on with `spec on` shorthand + removing hooks
    expect(await run(['spec', 'on'], fakeContext(dir).ctx)).toBe(0);
    expect(readOnSpecConfig(dir).blockDone).toBe(true);
    expect(await run(['spec', 'gate', '--remove'], fakeContext(dir).ctx)).toBe(0);
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);
    const codexInstall = fakeContext(dir);
    expect(await run(['spec', 'gate', '--install', '--agent', 'codex'], codexInstall.ctx)).toBe(0);
    expect(codexInstall.text()).toContain('Best effort in Codex.');
    expect(codexInstall.text()).not.toContain('Enforced in Claude Code');
    expect(installedAgentHooks(dir)).toEqual(['codex']);
    const stCodex = fakeContext(dir);
    expect(await run(['spec', 'status'], stCodex.ctx)).toBe(0);
    expect(stCodex.text()).toContain('hooks: Codex');
    expect(stCodex.text()).toContain('Best effort in Codex.');
    expect(stCodex.text()).not.toContain('Enforced in Claude Code');

    // Commented/malformed settings file is left untouched and error is reported
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    const rawCommented = '{\n  // keep me\n  "permissions": {}\n}\n';
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), rawCommented, 'utf8');
    const badInstall = fakeContext(dir);
    expect(await run(['spec', 'gate', '--install', '--agent', 'claude'], badInstall.ctx)).toBe(1);
    expect(badInstall.errors()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(rawCommented);

    // spec on with all target hook files unparseable says no hooks added and does not print enabled
    expect(await run(['spec', 'gate', '--remove', '--agent', 'codex'], fakeContext(dir).ctx)).toBe(0);
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor', 'hooks.json'), '{ bad', 'utf8');
    const badOn = fakeContext(dir);
    expect(await run(['spec', 'on'], badOn.ctx)).toBe(1);
    expect(badOn.text()).toContain('On spec gate: no agent hooks were added.');
    expect(badOn.text()).not.toContain('enabled');
    expect(readOnSpecConfig(dir).blockDone).toBe(false);
  });

  it('treats hand-added on-spec-gate.mjs hooks in commented files as installed and blocks on drift', async () => {
    const claudeManual = '{\n  // hand-added hook\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node .luci/hooks/on-spec-gate.mjs --agent claude" }] }] }\n}\n';
    const cursorManual = '{\n  // hand-added hook\n  "version": 1,\n  "hooks": { "stop": [{ "command": "node .luci/hooks/on-spec-gate.mjs --agent cursor" }] }\n}\n';
    const dir = tempProject({
      '.claude/settings.json': claudeManual,
      '.cursor/hooks.json': cursorManual
    });
    expect(await run(['init', '--yes'], fakeContext(dir).ctx)).toBe(0);
    expect(installedAgentHooks(dir)).toEqual(['claude', 'cursor']);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);

    // spec gate --on enables the gate without modifying commented files and lists them under Added by hand
    const onRes = fakeContext(dir);
    expect(await run(['spec', 'gate', '--on'], onRes.ctx)).toBe(0);
    expect(onRes.text()).toContain('Added by hand: .claude/settings.json, .cursor/hooks.json.');
    expect(onRes.text()).not.toContain('Hook files:');
    expect(readOnSpecConfig(dir).blockDone).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')).toBe(claudeManual);
    expect(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8')).toBe(cursorManual);
    expect(fs.existsSync(path.join(dir, '.luci', 'hooks', 'on-spec-gate.mjs'))).toBe(true);

    // doctor recognizes installed hooks without parse warnings
    const doc = fakeContext(dir);
    expect(await run(['doctor'], doc.ctx)).toBe(0);
    expect(doc.text()).not.toContain("Couldn't read");
    expect(doc.text()).not.toContain("add Luci's hook by hand");

    // Drifting component is blocked by the gate
    fs.mkdirSync(path.join(dir, '.luci', 'design'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.luci', 'design', 'card.design.md'), '# Card\n');
    new SpecStore(dir).saveVerdicts({
      components: [{
        id: '.card::/',
        name: 'Pricing Card',
        selector: '.card',
        page: 'http://127.0.0.1:3000/',
        ruleFile: '.luci/design/card.design.md',
        state: 'drift',
        checkedAt: '2026-11-29T12:00:00.000Z',
        widthsChecked: [1440],
        matches: 4,
        differences: [{
          kind: 'style',
          part: 'container',
          property: 'padding',
          expected: '16px',
          actual: '12px',
          comment: 'padding 12px, rule says 16px',
          priority: 'medium'
        }],
        fixRounds: 0,
        needsHuman: false
      }],
      at: '2026-11-29T12:00:00.000Z'
    });
    const gate = fakeContext(dir);
    gate.ctx.stdinText = JSON.stringify({ stop_hook_active: false });
    expect(await run(['spec', 'gate', '--agent', 'claude'], gate.ctx)).toBe(2);
    expect(gate.errors()).toContain('Pricing Card');
  });

  it('does not count a commented-out mention of on-spec-gate.mjs as an installed hook', async () => {
    const commentedOnly = '{\n  // old: node .luci/local/on-spec-gate.mjs\n  "permissions": {}\n}\n';
    const dir = tempProject({
      '.claude/settings.json': commentedOnly,
      '.cursor/hooks.json': '{ broken'
    });
    expect(await run(['init', '--yes'], fakeContext(dir).ctx)).toBe(0);
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);

    const onRes = fakeContext(dir);
    expect(await run(['spec', 'gate', '--on'], onRes.ctx)).toBe(1);
    expect(installedAgentHooks(dir)).toEqual([]);
    expect(readOnSpecConfig(dir).blockDone).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8')).toBe(commentedOnly);
  });

  it('reads and updates local user role in ~/.luci/profile.json (roles only)', async () => {
    const dir = tempProject();
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-role-home-'));
    extraTemps.push(fakeHome);
    process.env['LUCI_HOME'] = fakeHome;

    const getDefault = fakeContext(dir);
    expect(await run(['spec', 'role'], getDefault.ctx)).toBe(0);
    expect(getDefault.text()).toContain('Your role: Designer');

    const setDev = fakeContext(dir);
    expect(await run(['spec', 'role', 'developer'], setDev.ctx)).toBe(0);
    expect(setDev.text()).toContain('Saved role: Developer');

    const bad = fakeContext(dir);
    expect(await run(['spec', 'role', 'Alice'], bad.ctx)).toBe(1);
    expect(bad.errors()).toContain('roles only, never personal names');
  });
});
