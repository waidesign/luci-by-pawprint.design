import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_UPDATE_PREFERENCES,
  compareSemver,
  defaultUpgradeRunner,
  detectInstallMethod,
  formatReleaseNotesExcerpt,
  formatWindowsShellArg,
  getUpdateStatus,
  isLuciBinEexist,
  readUpdateCache,
  readUpdatePreferences,
  readUserRole,
  runCliUpgrade,
  writeUpdatePreferences,
  writeUserRole,
  type FetchLike
} from '../src/index.js';

const temps: string[] = [];
function tempHome(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-upd-home-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('updateChecker & user update preferences', () => {
  it('compares semver strings accurately including prereleases', () => {
    expect(compareSemver('0.7.0', '0.6.0')).toBe(1);
    expect(compareSemver('0.6.0', '0.7.0')).toBe(-1);
    expect(compareSemver('0.7.0', 'v0.7.0')).toBe(0);
    expect(compareSemver('0.7.0', '0.7.0-beta.1')).toBe(1);
    expect(compareSemver('1.0.0', '0.99.99')).toBe(1);
  });

  it('persists update preferences in ~/.luci/profile.json without clobbering role', () => {
    const home = tempHome();
    expect(readUpdatePreferences(home)).toEqual(DEFAULT_UPDATE_PREFERENCES);

    writeUserRole('Developer', home);
    writeUpdatePreferences({ check: true, auto: true, dismissedVersion: '0.7.0' }, home);

    expect(readUserRole(home)).toBe('Developer');
    expect(readUpdatePreferences(home)).toEqual({ check: true, auto: true, dismissedVersion: '0.7.0' });

    // Writing role later keeps update preferences intact
    writeUserRole('PM', home);
    expect(readUserRole(home)).toBe('PM');
    expect(readUpdatePreferences(home)).toEqual({ check: true, auto: true, dismissedVersion: '0.7.0' });
  });

  it('fetches npm latest + GitHub release notes once, caches for 24h, and honors check=false / LUCI_NO_UPDATE_CHECK', async () => {
    const home = tempHome();
    let calls = 0;
    const fakeFetch: FetchLike = async (url) => {
      calls++;
      if (url.includes('registry.npmjs.org')) {
        return { ok: true, status: 200, json: async () => ({ version: '0.7.0' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          body: '## Highlights\n- On spec verification\n- Agent stop gate',
          html_url: 'https://github.com/waidesign/luci-by-pawprint.design/releases/tag/v0.7.0'
        })
      };
    };

    const t0 = Date.parse('2026-11-29T12:00:00.000Z');
    const first = await getUpdateStatus({
      currentVersion: '0.6.0',
      homeDir: home,
      now: () => t0,
      fetchImpl: fakeFetch,
      env: {}
    });
    expect(first.updateAvailable).toBe(true);
    expect(first.latestVersion).toBe('0.7.0');
    expect(first.releaseNotes).toContain('On spec verification');
    expect(first.dismissed).toBe(false);
    expect(calls).toBe(2);
    expect(readUpdateCache(home)?.latestVersion).toBe('0.7.0');

    // Second call within 24h uses cache with zero network requests
    const second = await getUpdateStatus({
      currentVersion: '0.6.0',
      homeDir: home,
      now: () => t0 + 60_000,
      fetchImpl: fakeFetch,
      env: {}
    });
    expect(second.updateAvailable).toBe(true);
    expect(calls).toBe(2);

    // Dismissing 0.7.0 marks dismissed=true
    writeUpdatePreferences({ dismissedVersion: '0.7.0' }, home);
    const dismissed = await getUpdateStatus({
      currentVersion: '0.6.0',
      homeDir: home,
      now: () => t0 + 120_000,
      fetchImpl: fakeFetch,
      env: {}
    });
    expect(dismissed.dismissed).toBe(true);

    // LUCI_NO_UPDATE_CHECK skips outbound fetch even when cache is expired
    const skipped = await getUpdateStatus({
      currentVersion: '0.6.0',
      homeDir: home,
      now: () => t0 + 48 * 3600_000,
      fetchImpl: fakeFetch,
      env: { LUCI_NO_UPDATE_CHECK: '1' }
    });
    expect(skipped.offlineOrSkipped).toBe(true);
    expect(calls).toBe(2);
  });

  it('refuses self-update inside a local monorepo checkout and runs npm/pnpm install for global installs', () => {
    const home = tempHome();
    const localMethod = detectInstallMethod();
    expect(localMethod.kind).toBe('local-dev');
    expect(localMethod.canSelfUpdate).toBe(false);

    const localRes = runCliUpgrade({ homeDir: home });
    expect(localRes.ok).toBe(false);
    expect(localRes.message).toContain('local development checkout');

    const globalEntry = path.join(os.tmpdir(), 'node_modules', '@luci-dev', 'cli', 'dist', 'bin.js');
    const globalMethod = detectInstallMethod(globalEntry);
    expect(globalMethod.kind).toBe('npm');
    expect(globalMethod.canSelfUpdate).toBe(true);

    const calls: string[] = [];
    const okRes = runCliUpgrade({
      homeDir: home,
      entryFile: globalEntry,
      targetVersion: '0.7.0',
      runner: (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        return { status: 0, stdout: 'added 1 package', stderr: '' };
      }
    });
    expect(okRes.ok).toBe(true);
    expect(calls).toEqual(['npm install -g @luci-dev/cli@0.7.0']);

    // Retries automatically with --force when Windows already has an older luci.ps1 shim (EEXIST)
    const eexistCalls: string[] = [];
    const eexistRes = runCliUpgrade({
      homeDir: home,
      entryFile: globalEntry,
      targetVersion: '0.7.0',
      runner: (cmd, args) => {
        eexistCalls.push(`${cmd} ${args.join(' ')}`);
        if (!args.includes('--force')) {
          return { status: 1, stdout: '', stderr: 'npm error code EEXIST\nnpm error File exists: luci.ps1' };
        }
        return { status: 0, stdout: 'added 1 package', stderr: '' };
      }
    });
    expect(eexistRes.ok).toBe(true);
    expect(eexistCalls).toEqual([
      'npm install -g @luci-dev/cli@0.7.0',
      'npm install -g @luci-dev/cli@0.7.0 --force'
    ]);

    // Retries automatically with --prefer-online on stale npm cache ETARGET
    const etargetCalls: string[] = [];
    const etargetRes = runCliUpgrade({
      homeDir: home,
      entryFile: globalEntry,
      targetVersion: '0.7.0',
      runner: (cmd, args) => {
        etargetCalls.push(`${cmd} ${args.join(' ')}`);
        if (!args.includes('--prefer-online')) {
          return { status: 1, stdout: '', stderr: 'npm error code ETARGET\nnpm error No matching version found' };
        }
        return { status: 0, stdout: 'added 1 package', stderr: '' };
      }
    });
    expect(etargetRes.ok).toBe(true);
    expect(etargetCalls).toEqual([
      'npm install -g @luci-dev/cli@0.7.0',
      'npm install -g @luci-dev/cli@0.7.0 --prefer-online'
    ]);

    // Preserves --prefer-online when ETARGET is followed by a Luci-shim EEXIST
    const comboCalls: string[] = [];
    const comboRes = runCliUpgrade({
      homeDir: home,
      entryFile: globalEntry,
      targetVersion: '0.7.0',
      runner: (cmd, args) => {
        comboCalls.push(`${cmd} ${args.join(' ')}`);
        if (!args.includes('--prefer-online')) {
          return { status: 1, stdout: '', stderr: 'npm error code ETARGET\nnpm error No matching version found' };
        }
        if (!args.includes('--force')) {
          return {
            status: 1,
            stdout: '',
            stderr: 'npm error code EEXIST\nnpm error path C:\\Users\\dev\\bin\\luci.ps1\nnpm error File exists: C:\\Users\\dev\\bin\\luci.ps1'
          };
        }
        return { status: 0, stdout: 'added 1 package', stderr: '' };
      }
    });
    expect(comboRes.ok).toBe(true);
    expect(comboCalls).toEqual([
      'npm install -g @luci-dev/cli@0.7.0',
      'npm install -g @luci-dev/cli@0.7.0 --prefer-online',
      'npm install -g @luci-dev/cli@0.7.0 --prefer-online --force'
    ]);

    // Refuses --force when EEXIST names another package's command file
    const otherCalls: string[] = [];
    const otherRes = runCliUpgrade({
      homeDir: home,
      entryFile: globalEntry,
      targetVersion: '0.7.0',
      runner: (cmd, args) => {
        otherCalls.push(`${cmd} ${args.join(' ')}`);
        return {
          status: 1,
          stdout: '',
          stderr: 'npm error code EEXIST\nnpm error path /usr/local/bin/other-tool\nnpm error File exists: /usr/local/bin/other-tool'
        };
      }
    });
    expect(otherRes.ok).toBe(false);
    expect(otherCalls).toEqual(['npm install -g @luci-dev/cli@0.7.0']);

    // Refuses --force when EEXIST does not report a conflicting path
    const bareCalls: string[] = [];
    const bareRes = runCliUpgrade({
      homeDir: home,
      entryFile: globalEntry,
      targetVersion: '0.7.0',
      runner: (cmd, args) => {
        bareCalls.push(`${cmd} ${args.join(' ')}`);
        return { status: 1, stdout: '', stderr: 'npm error code EEXIST\nnpm error EEXIST: file already exists' };
      }
    });
    expect(bareRes.ok).toBe(false);
    expect(bareCalls).toEqual(['npm install -g @luci-dev/cli@0.7.0']);
  });

  it('isLuciBinEexist only matches Luci CLI command shims', () => {
    expect(isLuciBinEexist('npm error code EEXIST\nnpm error path C:\\bin\\luci.ps1\nnpm error File exists: C:\\bin\\luci.ps1')).toBe(true);
    expect(isLuciBinEexist('npm error code EEXIST\nnpm error path C:\\bin\\luci.cmd')).toBe(true);
    expect(isLuciBinEexist('npm ERR! code EEXIST\nnpm ERR! path /usr/local/bin/luci')).toBe(true);
    expect(isLuciBinEexist('npm ERR! code EEXIST\nnpm ERR! File exists: /usr/local/bin/luci-dev')).toBe(true);
    expect(isLuciBinEexist('npm error code EEXIST\nnpm error path C:\\Users\\me\\luci\\other-tool.ps1')).toBe(false);
    expect(isLuciBinEexist('npm error code EEXIST\nnpm error path /usr/local/bin/luci\nnpm error File exists: /usr/local/bin/other-tool')).toBe(false);
    expect(isLuciBinEexist('npm error code EEXIST\nnpm error EEXIST: file already exists')).toBe(false);
  });

  it('formats Windows command args cleanly and runs without Node DEP0190 warnings', () => {
    expect(formatWindowsShellArg('npm.cmd')).toBe('npm.cmd');
    expect(formatWindowsShellArg('@luci-dev/cli@0.7.1')).toBe('@luci-dev/cli@0.7.1');
    expect(formatWindowsShellArg('C:\\Program Files\\nodejs\\npm.cmd')).toBe('"C:\\Program Files\\nodejs\\npm.cmd"');
    expect(() => formatWindowsShellArg('bad\narg')).toThrow();

    const warnings: string[] = [];
    const onWarning = (w: Error & { code?: string }) => {
      warnings.push(`${w.code ?? ''}:${w.message}`);
    };
    process.on('warning', onWarning);
    try {
      const binDir = tempHome();
      if (process.platform === 'win32') {
        fs.writeFileSync(path.join(binDir, 'npm.cmd'), '@echo off\r\necho ARGS=%*\r\n', 'utf8');
        const shimPath = path.join(binDir, 'npm.cmd');
        const res = defaultUpgradeRunner(shimPath, ['install', '-g', '@luci-dev/cli@0.7.1']);
        expect(res.error).toBeUndefined();
        expect(res.status).toBe(0);
        expect(res.stdout).toContain('@luci-dev/cli@0.7.1');
        expect(res.stderr).not.toContain('DEP0190');
      } else {
        const res = defaultUpgradeRunner(process.execPath, ['-e', 'console.log(process.argv.slice(1).join(","))', 'install', '@luci-dev/cli@0.7.1']);
        expect(res.error).toBeUndefined();
        expect(res.status).toBe(0);
        expect(res.stdout).toContain('@luci-dev/cli@0.7.1');
      }
    } finally {
      process.off('warning', onWarning);
    }
    expect(warnings.filter(w => w.includes('DEP0190'))).toEqual([]);
  });

  it('strips GitHub Full Changelog boilerplate and formats CHANGELOG headings/bullets cleanly', () => {
    expect(
      formatReleaseNotesExcerpt('**Full Changelog**: https://github.com/waidesign/luci-by-pawprint.design/commits/v0.7.0')
    ).toBe('');

    const formatted = formatReleaseNotesExcerpt(
      '### Fixes\n- **Safer upgrades:** Uses `--prefer-online`.\n- **Release notes:** Reads from `CHANGELOG.md`.\n\n**Full Changelog**: https://github.com/example/compare'
    );
    expect(formatted).toBe(
      'Fixes:\n- Safer upgrades: Uses `--prefer-online`.\n- Release notes: Reads from `CHANGELOG.md`.'
    );
    expect(formatted).not.toContain('Full Changelog');
    expect(formatted).not.toContain('**');

    // Keep child_process spawn check strictly non-throwing under --throw-deprecation when built
    const checkChild = spawnSync(
      process.execPath,
      ['--throw-deprecation', '-e', 'process.exit(0)'],
      { encoding: 'utf8' }
    );
    expect(checkChild.status).toBe(0);
  });
});
