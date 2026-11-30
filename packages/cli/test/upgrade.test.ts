import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readUpdatePreferences, writeUpdatePreferences, type FetchLike } from '@luci-dev/brain';
import { run } from '../src/index.js';
import { maybePromptForUpdate } from '../src/commands/upgrade.js';
import { fakeContext, tempProject } from './helpers.js';

function fakeFetch(latest = '9.9.0', notes = '## Highlights\n- Faster On spec\n- Better layout planning'): FetchLike {
  return async (url: string) => {
    if (url.includes('registry.npmjs.org')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: latest })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: `v${latest}`,
        name: `Luci v${latest}`,
        body: notes,
        html_url: `https://github.com/waidesign/luci-by-pawprint.design/releases/tag/v${latest}`
      })
    };
  };
}

const GLOBAL_NPM_ENTRY = '/usr/local/lib/node_modules/@luci-dev/cli/dist/bin.js';

describe('luci upgrade & update prompts', () => {
  let homeDir: string;
  let origHome: string | undefined;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-upgrade-home-'));
    origHome = process.env['LUCI_HOME'];
    process.env['LUCI_HOME'] = homeDir;
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env['LUCI_HOME'];
    else process.env['LUCI_HOME'] = origHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('checks for updates with --check and prints release notes with --notes', async () => {
    const dir = tempProject();
    const runner = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const f = fakeContext(dir);
    f.ctx.fetchImpl = fakeFetch('9.9.0');
    f.ctx.upgradeRunner = runner;
    f.ctx.entryFile = GLOBAL_NPM_ENTRY;

    expect(await run(['upgrade', '--check'], f.ctx)).toBe(0);
    expect(f.text()).toContain('Luci 9.9.0 is available');
    expect(f.text()).toContain('Faster On spec');
    expect(f.text()).toContain('npm install -g @luci-dev/cli@latest');
    expect(runner).not.toHaveBeenCalled();

    const fNotes = fakeContext(dir);
    fNotes.ctx.fetchImpl = fakeFetch('9.9.0');
    fNotes.ctx.entryFile = GLOBAL_NPM_ENTRY;
    expect(await run(['upgrade', '--notes'], fNotes.ctx)).toBe(0);
    expect(fNotes.text()).toContain("What's new:");
    expect(fNotes.text()).toContain('https://github.com/waidesign/luci-by-pawprint.design/releases/tag/v9.9.0');
  });

  it('toggles --auto and --check-updates preferences in ~/.luci/profile.json', async () => {
    const dir = tempProject();
    const f1 = fakeContext(dir);
    expect(await run(['upgrade', '--auto', 'on'], f1.ctx)).toBe(0);
    expect(readUpdatePreferences(homeDir)).toMatchObject({ check: true, auto: true });

    const f2 = fakeContext(dir);
    expect(await run(['upgrade', '--check-updates', 'off'], f2.ctx)).toBe(0);
    expect(readUpdatePreferences(homeDir)).toMatchObject({ check: false, auto: true });

    const f3 = fakeContext(dir);
    expect(await run(['upgrade', '--auto', 'off'], f3.ctx)).toBe(0);
    expect(readUpdatePreferences(homeDir)).toMatchObject({ check: false, auto: false });

    const f4 = fakeContext(dir);
    expect(await run(['upgrade', '--check-updates', 'on'], f4.ctx)).toBe(0);
    expect(readUpdatePreferences(homeDir)).toMatchObject({ check: true, auto: false });
  });

  it('upgrades without prompting when --yes is passed', async () => {
    const dir = tempProject();
    const runner = vi.fn(() => ({ status: 0, stdout: 'added 1 package', stderr: '' }));
    const f = fakeContext(dir);
    f.ctx.fetchImpl = fakeFetch('9.9.0');
    f.ctx.upgradeRunner = runner;
    f.ctx.entryFile = GLOBAL_NPM_ENTRY;

    expect(await run(['upgrade', '--yes'], f.ctx)).toBe(0);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith('npm', ['install', '-g', '@luci-dev/cli@9.9.0']);
    expect(f.text()).toContain('Updated Luci');
    expect(f.asked).toHaveLength(0);
  });

  it('prompts interactively on luci upgrade and respects yes, no, and skip', async () => {
    const dir = tempProject();
    // Skip records dismissedVersion
    const fSkip = fakeContext(dir, { isTTY: true, answers: ['skip'] });
    fSkip.ctx.fetchImpl = fakeFetch('9.9.0');
    fSkip.ctx.entryFile = GLOBAL_NPM_ENTRY;
    expect(await run(['upgrade'], fSkip.ctx)).toBe(0);
    expect(readUpdatePreferences(homeDir).dismissedVersion).toBe('9.9.0');
    expect(fSkip.text()).toContain('Skipped 9.9.0');

    // No does not run upgrade
    writeUpdatePreferences({ dismissedVersion: null }, homeDir);
    const runnerNo = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const fNo = fakeContext(dir, { isTTY: true, answers: ['n'] });
    fNo.ctx.fetchImpl = fakeFetch('9.9.0');
    fNo.ctx.upgradeRunner = runnerNo;
    fNo.ctx.entryFile = GLOBAL_NPM_ENTRY;
    expect(await run(['upgrade'], fNo.ctx)).toBe(0);
    expect(runnerNo).not.toHaveBeenCalled();

    // Yes runs upgrade
    const runnerYes = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const fYes = fakeContext(dir, { isTTY: true, answers: ['y'] });
    fYes.ctx.fetchImpl = fakeFetch('9.9.0');
    fYes.ctx.upgradeRunner = runnerYes;
    fYes.ctx.entryFile = GLOBAL_NPM_ENTRY;
    expect(await run(['upgrade'], fYes.ctx)).toBe(0);
    expect(runnerYes).toHaveBeenCalledTimes(1);
  });

  it('maybePromptForUpdate auto-updates when auto=true and prompts when auto=false', async () => {
    const dir = tempProject();
    // auto=false + isTTY=true -> prompts and updates on 'y'
    const runnerPrompt = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const fPrompt = fakeContext(dir, { isTTY: true, answers: ['y'] });
    fPrompt.ctx.fetchImpl = fakeFetch('9.9.0');
    fPrompt.ctx.upgradeRunner = runnerPrompt;
    fPrompt.ctx.entryFile = GLOBAL_NPM_ENTRY;
    await maybePromptForUpdate(fPrompt.ctx);
    expect(fPrompt.asked).toHaveLength(1);
    expect(runnerPrompt).toHaveBeenCalledTimes(1);

    // auto=true -> upgrades automatically without prompting
    writeUpdatePreferences({ check: true, auto: true, dismissedVersion: null }, homeDir);
    const runnerAuto = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const fAuto = fakeContext(dir, { isTTY: true });
    fAuto.ctx.fetchImpl = fakeFetch('9.9.0');
    fAuto.ctx.upgradeRunner = runnerAuto;
    fAuto.ctx.entryFile = GLOBAL_NPM_ENTRY;
    await maybePromptForUpdate(fAuto.ctx);
    expect(fAuto.asked).toHaveLength(0);
    expect(runnerAuto).toHaveBeenCalledTimes(1);
    expect(fAuto.text()).toContain('auto-update is on');

    // check=false -> skips fetch completely
    writeUpdatePreferences({ check: false, auto: true, dismissedVersion: null }, homeDir);
    const fetchSpy = vi.fn(fakeFetch('9.9.0'));
    const fOff = fakeContext(dir, { isTTY: true });
    fOff.ctx.fetchImpl = fetchSpy;
    fOff.ctx.entryFile = GLOBAL_NPM_ENTRY;
    await maybePromptForUpdate(fOff.ctx);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('extracts CHANGELOG.md version sections and displays all excerpted lines in luci upgrade', async () => {
    const scriptPath = fileURLToPath(new URL('../../../scripts/release-notes.mjs', import.meta.url));
    const changelogPath = fileURLToPath(new URL('../../../CHANGELOG.md', import.meta.url));
    const r071 = spawnSync(process.execPath, [scriptPath, '0.7.1', '--changelog', changelogPath], { encoding: 'utf8' });
    expect(r071.status).toBe(0);
    expect(r071.stdout).toContain('Safer Windows & stale-cache CLI upgrades');
    expect(r071.stdout).not.toContain('## 0.7.0');
    const rMissing = spawnSync(process.execPath, [scriptPath, '9.9.9', '--changelog', changelogPath], { encoding: 'utf8' });
    expect(rMissing.status).toBe(0);
    expect(rMissing.stdout.trim()).toBe('');

    const dir = tempProject();
    // Multi-line release (> 8 lines) shows every excerpted line under What's new
    const longNotes = [
      '### Fixes',
      '- **Line 1:** First change',
      '- **Line 2:** Second change',
      '- **Line 3:** Third change',
      '- **Line 4:** Fourth change',
      '- **Line 5:** Fifth change',
      '- **Line 6:** Sixth change',
      '- **Line 7:** Seventh change',
      '- **Line 8:** Eighth change',
      '- **Line 9:** Ninth change',
      '- **Line 10:** Tenth change'
    ].join('\n');

    const fLong = fakeContext(dir);
    fLong.ctx.fetchImpl = fakeFetch('9.9.0', longNotes);
    fLong.ctx.entryFile = GLOBAL_NPM_ENTRY;
    expect(await run(['upgrade', '--notes'], fLong.ctx)).toBe(0);
    expect(fLong.text()).toContain("What's new:");
    expect(fLong.text()).toContain('Tenth change');
    expect(fLong.text()).not.toContain('**Line 1:**');

    // Releases that only contain GitHub's Full Changelog link don't print a redundant What's new block
    const fBoilerplate = fakeContext(dir);
    fBoilerplate.ctx.fetchImpl = fakeFetch(
      '9.9.1',
      '**Full Changelog**: https://github.com/waidesign/luci-by-pawprint.design/commits/v9.9.1'
    );
    fBoilerplate.ctx.entryFile = GLOBAL_NPM_ENTRY;
    expect(await run(['upgrade', '--notes'], fBoilerplate.ctx)).toBe(0);
    expect(fBoilerplate.text()).not.toContain("What's new:");
    expect(fBoilerplate.text()).toContain('Release notes: https://github.com/waidesign/luci-by-pawprint.design/releases/tag/v9.9.1');
  });
});
