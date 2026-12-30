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
  updateCachePath,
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

  const REPO = 'https://github.com/waidesign/luci-by-pawprint.design';
  const T0 = Date.parse('2026-12-30T12:00:00.000Z');
  const writeCache = (home: string, cache: Record<string, unknown>) =>
    fs.writeFileSync(updateCachePath(home), JSON.stringify({ checkedAt: new Date(T0).toISOString(), releaseNotes: null, releaseUrl: `${REPO}/releases`, ...cache }));
  const npmAnswer = (version: unknown, release: Record<string, unknown> = {}): FetchLike => async url =>
    ({ ok: true, status: 200, json: async () => (url.includes('registry.npmjs.org') ? { version } : release) });
  const noFetch: FetchLike = async () => { throw new Error('offline'); };
  const upgradeTo = (home: string, targetVersion: string | null, layout: 'npm' | 'pnpm' = 'npm') => {
    const calls: string[][] = [];
    const entryFile = path.join(os.tmpdir(), ...(layout === 'pnpm' ? ['pnpm', 'global', '5'] : []), 'node_modules', '@luci-dev', 'cli', 'dist', 'bin.js');
    const res = runCliUpgrade({ homeDir: home, entryFile, targetVersion, runner: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stdout: '', stderr: '' }; } });
    return { res, calls };
  };
  const BAD_VERSIONS = [
    '99.0.0 & calc.exe', '99.0.0" & calc.exe & "', '99.0.0;id', '99.0.0 --registry=https://evil.example', '99.0.0\nid',
    '99.0.0 || evil', '99.0.0-$(id)', '99.0.0-%PATH%', '99.0.0-beta 1', '99.0.0-', 'npm:evil@99.0.0', '../evil', 'https://evil.example/x.tgz',
    'latest', '^99.0.0', '99', '99.0', '99.0.0.1', 'v99.0.0', '99.0.0+build'
  ];

  it('security 4: a tampered cache never reaches the install command', async () => {
    for (const bad of BAD_VERSIONS) {
      const home = tempHome();
      writeCache(home, { latestVersion: bad });
      const status = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: home, now: () => T0 + 60_000, cacheOnly: true, env: {} });
      expect(status.latestVersion, bad).toBeNull();
      expect(status.updateAvailable, bad).toBe(false);

      // The same check on npm's answer
      const fromNpm = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: tempHome(), now: () => T0, force: true, fetchImpl: npmAnswer(bad), env: {} });
      expect(fromNpm.latestVersion, bad).toBeNull();
      expect(fromNpm.updateAvailable, bad).toBe(false);

      // And right before the install: the latest version, with no version number claimed
      for (const layout of ['npm', 'pnpm'] as const) {
        const { res, calls } = upgradeTo(home, bad, layout);
        expect(calls, bad).toEqual([layout === 'pnpm' ? ['pnpm', 'add', '-g', '@luci-dev/cli@latest'] : ['npm', 'install', '-g', '@luci-dev/cli@latest']]);
        expect(res).toMatchObject({ ok: true, updatedTo: null, message: 'Updated Luci CLI to the latest version. Restart `luci serve` if it is running.' });
      }
    }

    // A tampered cache is not trusted for 24 hours: the next check asks npm again
    const home = tempHome();
    writeCache(home, { latestVersion: '99.0.0 & calc.exe', releaseNotes: 'Tampered notes' });
    const healed = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: home, now: () => T0 + 60_000, fetchImpl: npmAnswer('0.9.0'), env: {} });
    expect(healed).toMatchObject({ latestVersion: '0.9.0', updateAvailable: true, releaseNotes: null });
  });

  it('security 4: 0.9.0 and 0.9.0-beta.1 still work', async () => {
    for (const version of ['0.9.0', '0.9.0-beta.1', '10.20.30', '0.9.0-rc-2.x']) {
      const home = tempHome();
      const first = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: home, now: () => T0, fetchImpl: npmAnswer(version), env: {} });
      expect(first).toMatchObject({ latestVersion: version, updateAvailable: true, releaseUrl: `${REPO}/releases/tag/v${version}` });
      // Then from the cache, with no request
      const cached = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: home, now: () => T0 + 60_000, fetchImpl: noFetch, env: {} });
      expect(cached).toMatchObject({ latestVersion: version, updateAvailable: true, releaseUrl: `${REPO}/releases/tag/v${version}` });

      const { res, calls } = upgradeTo(home, cached.latestVersion);
      expect(calls).toEqual([['npm', 'install', '-g', `@luci-dev/cli@${version}`]]);
      expect(res).toMatchObject({ ok: true, updatedTo: version, message: `Updated Luci CLI to ${version}. Restart \`luci serve\` if it is running.` });
    }
  });

  it("security 4: the release notes link always points to Luci's own GitHub address", async () => {
    const tag = `${REPO}/releases/tag/v0.9.0`;
    const bad = [
      'https://github.com/evil/luci-by-pawprint.design/releases/tag/v0.9.0',
      'https://github.com/waidesign/luci-by-pawprint.design.evil/releases/tag/v0.9.0',
      `${REPO}/releases/../../../evil/repo`,
      `${REPO}/releases/%2e%2e/%2e%2e/%2e%2e/evil/repo`,
      'https://github.com.evil.example/waidesign/luci-by-pawprint.design/releases',
      'https://github.com@evil.example/waidesign/luci-by-pawprint.design/releases',
      `http://github.com/waidesign/luci-by-pawprint.design/releases`,
      'javascript:alert(1)',
      'not a link'
    ];
    for (const url of bad) {
      const fromGitHub = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: tempHome(), now: () => T0, fetchImpl: npmAnswer('0.9.0', { body: '- New', html_url: url }), env: {} });
      expect(fromGitHub.releaseUrl, url).toBe(tag);

      const home = tempHome();
      writeCache(home, { latestVersion: '0.9.0', releaseUrl: url });
      const fromCache = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: home, now: () => T0 + 60_000, cacheOnly: true, env: {} });
      expect(fromCache, url).toMatchObject({ latestVersion: '0.9.0', releaseUrl: `${REPO}/releases` });
    }
    for (const url of [tag, `${REPO}/releases`]) {
      const good = await getUpdateStatus({ currentVersion: '0.8.2', homeDir: tempHome(), now: () => T0, fetchImpl: npmAnswer('0.9.0', { body: '- New', html_url: url }), env: {} });
      expect(good.releaseUrl).toBe(url);
    }
  });
});
