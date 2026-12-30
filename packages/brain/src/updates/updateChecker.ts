/**
 * Local-first update checker, 24h cache, release notes fetcher, and safe CLI upgrader.
 *
 * Privacy:
 * - Zero telemetry, zero user identifiers, zero project data sent.
 * - Only performs read-only GET requests to the public npm registry (latest version)
 *   and GitHub Releases (release notes for that tag) when `updates.check` is enabled
 *   and `LUCI_NO_UPDATE_CHECK` is not set.
 * - Caches results locally in `~/.luci/update-check.json` for 24 hours.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomic } from '../feedback/feedbackStore.js';
import { luciHome } from '../memory/paths.js';
import { readUpdatePreferences, type UpdatePreferences } from '../memory/userProfile.js';

export const UPDATE_CACHE_FILE = 'update-check.json';
export const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const NPM_LATEST_URL = 'https://registry.npmjs.org/@luci-dev/cli/latest';
export const GITHUB_REPO_SLUG = 'waidesign/luci-by-pawprint.design';
export const GITHUB_RELEASES_PAGE = `https://github.com/${GITHUB_REPO_SLUG}/releases`;
export const NO_UPDATE_CHECK_ENV = 'LUCI_NO_UPDATE_CHECK';

export interface UpdateCache {
  checkedAt: string;
  latestVersion: string | null;
  releaseNotes: string | null;
  releaseUrl: string;
}

export interface InstallMethod {
  kind: 'npm' | 'pnpm' | 'local-dev';
  canSelfUpdate: boolean;
  command: string;
}

export interface UpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  dismissed: boolean;
  checkedAt: string | null;
  releaseNotes: string | null;
  releaseUrl: string;
  preferences: UpdatePreferences;
  install: InstallMethod;
  offlineOrSkipped?: boolean;
}

export interface UpgradeResult {
  ok: boolean;
  command: string;
  updatedTo?: string | null;
  message: string;
  error?: string;
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type CommandRunner = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string; error?: Error };

/** Parse a SemVer string (e.g. "0.7.0", "v0.7.0-beta.1") into comparable parts. */
export function compareSemver(a: string, b: string): number {
  const clean = (v: string) => v.trim().replace(/^v/i, '');
  const split = (v: string) => {
    const [core = '0.0.0', pre = ''] = clean(v).split('-', 2);
    const nums = core.split('.').map(n => Number.parseInt(n, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre };
  };
  const pa = split(a);
  const pb = split(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  // Release beats prerelease of same version
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre > pb.pre ? 1 : -1;
}

/**
 * A plain version: three numbers and an optional pre-release ("0.9.0", "0.9.0-beta.1"), or null. The version
 * goes into the install command, and it comes from a file any program can write and from the network.
 */
function plainVersion(value: unknown): string | null {
  const version = typeof value === 'string' ? value.trim() : '';
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ? version : null;
}

/** A release notes link, only when it is on Luci's own releases page, else null. */
function luciReleaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const { href } = new URL(value.trim()); // resolves "..", so the check sees the real address
    return href === GITHUB_RELEASES_PAGE || href.startsWith(`${GITHUB_RELEASES_PAGE}/`) ? href : null;
  } catch {
    return null;
  }
}

export function updateCachePath(homeDir?: string): string {
  return path.join(homeDir ?? luciHome(), UPDATE_CACHE_FILE);
}

export function readUpdateCache(homeDir?: string): UpdateCache | null {
  try {
    const raw = JSON.parse(fs.readFileSync(updateCachePath(homeDir), 'utf8')) as Partial<UpdateCache>;
    if (typeof raw?.checkedAt !== 'string') return null;
    const latestVersion = plainVersion(raw.latestVersion);
    // Not something Luci wrote: trust none of it, so the next check asks npm again
    if (raw.latestVersion && !latestVersion) return null;
    return {
      checkedAt: raw.checkedAt,
      latestVersion,
      releaseNotes: typeof raw.releaseNotes === 'string' && raw.releaseNotes.trim() ? raw.releaseNotes.trim() : null,
      releaseUrl: luciReleaseUrl(raw.releaseUrl) ?? GITHUB_RELEASES_PAGE
    };
  } catch {
    return null;
  }
}

export function writeUpdateCache(cache: UpdateCache, homeDir?: string): void {
  const file = updateCachePath(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(cache, null, 2)}\n`);
}

export function clearUpdateCache(homeDir?: string): void {
  try { fs.unlinkSync(updateCachePath(homeDir)); } catch { /* ignore */ }
}

/** Detect whether Luci is running from a local monorepo checkout, global pnpm, or global npm. */
export function detectInstallMethod(entryFile: string = fileURLToPath(import.meta.url)): InstallMethod {
  const resolved = path.resolve(entryFile);
  // Check up to 5 parent folders for a workspace root (developing Luci locally)
  let curr = path.dirname(resolved);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(curr, 'pnpm-workspace.yaml')) && fs.existsSync(path.join(curr, 'packages', 'cli'))) {
      return {
        kind: 'local-dev',
        canSelfUpdate: false,
        command: 'npm install -g @luci-dev/cli@latest'
      };
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  const lower = resolved.toLowerCase().replace(/\\/g, '/');
  if (lower.includes('/pnpm/global/') || lower.includes('/.pnpm-store/') || lower.includes('/pnpm-global/')) {
    return {
      kind: 'pnpm',
      canSelfUpdate: true,
      command: 'pnpm add -g @luci-dev/cli@latest'
    };
  }
  return {
    kind: 'npm',
    canSelfUpdate: true,
    command: 'npm install -g @luci-dev/cli@latest'
  };
}

/** Trim GitHub Release / CHANGELOG markdown into readable lines without raw markdown noise. */
export function formatReleaseNotesExcerpt(rawBody: string, maxLines = 14, maxChars = 1500): string {
  const lines = rawBody
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map(l => l.trimEnd())
    .filter(l => !/^\*{0,2}Full Changelog\*{0,2}\s*:/i.test(l.trim()))
    .map(l => {
      const trimmed = l.trim();
      const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
      if (heading?.[1]) return `${heading[1].replace(/\*\*([^*]+)\*\*/g, '$1').trim()}:`;
      return l.replace(/\*\*([^*]+)\*\*/g, '$1');
    })
    .filter((l, idx, arr) => l.trim().length > 0 || (idx > 0 && arr[idx - 1]!.trim().length > 0))
    .slice(0, maxLines);

  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();

  const kept: string[] = [];
  let len = 0;
  for (const line of lines) {
    const nextLen = kept.length === 0 ? line.length : len + 1 + line.length;
    if (nextLen <= maxChars) {
      kept.push(line);
      len = nextLen;
    } else if (kept.length === 0) {
      kept.push(`${line.slice(0, maxChars - 1).trimEnd()}…`);
      break;
    } else {
      break;
    }
  }
  return kept.join('\n').trim();
}

async function fetchJsonWithTimeout(fetchImpl: FetchLike, url: string, timeoutMs: number): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json', 'user-agent': 'luci-cli' },
      signal: controller.signal
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface CheckUpdateOptions {
  currentVersion: string;
  homeDir?: string;
  force?: boolean;
  cacheOnly?: boolean;
  timeoutMs?: number;
  now?: () => number;
  fetchImpl?: FetchLike;
  entryFile?: string;
  env?: NodeJS.ProcessEnv;
}

export function isUpdateCheckEnvDisabled(
  env: NodeJS.ProcessEnv = process.env,
  options: { allowInjectedFetch?: boolean } = {}
): boolean {
  const flag = (env[NO_UPDATE_CHECK_ENV] ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes') return true;
  if (options.allowInjectedFetch) return false;
  const ci = (env['CI'] ?? '').trim().toLowerCase();
  if (ci === '1' || ci === 'true') return true;
  return Boolean(env['VITEST']);
}

/**
 * Check for a newer Luci CLI release (using a 24h local cache unless `force: true`).
 * Never throws on network/offline errors.
 */
export async function getUpdateStatus(options: CheckUpdateOptions): Promise<UpdateStatus> {
  const {
    currentVersion,
    homeDir,
    force = false,
    cacheOnly = false,
    timeoutMs = 3000,
    now = () => Date.now(),
    fetchImpl = (globalThis.fetch as unknown as FetchLike | undefined),
    entryFile,
    env = process.env
  } = options;

  const preferences = readUpdatePreferences(homeDir);
  const install = detectInstallMethod(entryFile);
  const cached = readUpdateCache(homeDir);
  const nowMs = now();
  const cacheFresh = Boolean(
    cached &&
    !Number.isNaN(Date.parse(cached.checkedAt)) &&
    nowMs - Date.parse(cached.checkedAt) < UPDATE_CACHE_TTL_MS
  );

  let active = cached;
  let offlineOrSkipped = false;

  const envDisabled = isUpdateCheckEnvDisabled(env, { allowInjectedFetch: Boolean(options.fetchImpl) });
  const shouldFetch =
    !cacheOnly &&
    Boolean(fetchImpl) &&
    (force || (preferences.check && !envDisabled && !cacheFresh));

  if (shouldFetch && fetchImpl) {
    const npmData = await fetchJsonWithTimeout(fetchImpl, NPM_LATEST_URL, timeoutMs) as { version?: unknown } | null;
    const latestVersion = plainVersion(npmData?.version);
    if (latestVersion) {
      let releaseNotes: string | null = cached?.latestVersion === latestVersion ? cached.releaseNotes : null;
      let releaseUrl = `${GITHUB_RELEASES_PAGE}/tag/v${encodeURIComponent(latestVersion)}`;
      if (!releaseNotes && (!currentVersion || compareSemver(latestVersion, currentVersion) > 0)) {
        const ghUrl = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases/tags/v${encodeURIComponent(latestVersion)}`;
        const ghData = await fetchJsonWithTimeout(fetchImpl, ghUrl, timeoutMs) as { body?: unknown; html_url?: unknown } | null;
        if (typeof ghData?.body === 'string' && ghData.body.trim()) {
          releaseNotes = formatReleaseNotesExcerpt(ghData.body);
        }
        releaseUrl = luciReleaseUrl(ghData?.html_url) ?? releaseUrl;
      }
      active = {
        checkedAt: new Date(nowMs).toISOString(),
        latestVersion,
        releaseNotes,
        releaseUrl
      };
      try { writeUpdateCache(active, homeDir); } catch { /* ignore read-only home */ }
    } else {
      offlineOrSkipped = true;
    }
  } else if (!force && (!preferences.check || isUpdateCheckEnvDisabled(env))) {
    offlineOrSkipped = true;
  }

  const latestVersion = active?.latestVersion ?? null;
  const updateAvailable = Boolean(
    latestVersion &&
    currentVersion &&
    compareSemver(latestVersion, currentVersion) > 0
  );
  const dismissed = Boolean(
    updateAvailable &&
    latestVersion &&
    preferences.dismissedVersion === latestVersion
  );

  return {
    currentVersion,
    latestVersion,
    updateAvailable,
    dismissed,
    checkedAt: active?.checkedAt ?? null,
    releaseNotes: active?.releaseNotes ?? null,
    releaseUrl: active?.releaseUrl ?? GITHUB_RELEASES_PAGE,
    preferences,
    install,
    ...(offlineOrSkipped ? { offlineOrSkipped: true } : {})
  };
}

/**
 * Format one argument for a single-string Windows `cmd.exe` shell invocation.
 * Passing one escaped command string (with no `args` array) avoids Node's DEP0190 warning
 * while supporting `.cmd` shims like `npm.cmd` and `pnpm.cmd`.
 */
export function formatWindowsShellArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Command argument contains unsupported control characters.');
  }
  if (/^[A-Za-z0-9_@.,:/\\=-]+$/.test(arg)) return arg;
  const escaped = arg
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
  return `"${escaped}"`;
}

export const defaultUpgradeRunner: CommandRunner = (cmd, args) => {
  const isWin = process.platform === 'win32';
  if (isWin) {
    const bin = !cmd.endsWith('.cmd') && !cmd.endsWith('.exe') ? `${cmd}.cmd` : cmd;
    const commandLine = [bin, ...args].map(formatWindowsShellArg).join(' ');
    const res = spawnSync(commandLine, {
      encoding: 'utf8',
      shell: true,
      windowsHide: true,
      timeout: 120_000
    });
    return {
      status: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      ...(res.error ? { error: res.error } : {})
    };
  }
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 120_000
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    ...(res.error ? { error: res.error } : {})
  };
};

export interface RunUpgradeOptions {
  homeDir?: string;
  entryFile?: string;
  targetVersion?: string | null;
  runner?: CommandRunner;
}

const LUCI_CLI_BIN_SHIMS = new Set([
  'luci',
  'luci.cmd',
  'luci.ps1',
  'luci-dev',
  'luci-dev.cmd',
  'luci-dev.ps1'
]);

/**
 * Return true ONLY when npm's EEXIST error explicitly names Luci's own CLI
 * command shims (`luci`, `luci-dev`, with optional `.cmd`/`.ps1` extension).
 * Any collision on another package's file — or an unparseable EEXIST output —
 * returns false so `--force` never overwrites unrelated binaries.
 */
export function isLuciBinEexist(output: string): boolean {
  if (!/\bEEXIST\b|file already exists/i.test(output)) return false;

  const paths: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match =
      line.match(/^(?:npm\s+(?:error|ERR!)\s+)?path\s+(.+)$/i) ??
      line.match(/^(?:npm\s+(?:error|ERR!)\s+)?File exists:\s*(.+)$/i);
    if (match?.[1]) {
      const cleaned = match[1].trim().replace(/^['"`]|['"`]$/g, '');
      if (cleaned) paths.push(cleaned);
    }
  }
  if (paths.length === 0) return false;

  return paths.every((p) => {
    const base = p.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? '';
    return LUCI_CLI_BIN_SHIMS.has(base);
  });
}

/**
 * Upgrade the globally installed `@luci-dev/cli` package via npm/pnpm.
 * Refuses to overwrite a local monorepo dev checkout and returns the manual command cleanly.
 */
export function runCliUpgrade(options: RunUpgradeOptions = {}): UpgradeResult {
  const install = detectInstallMethod(options.entryFile);
  if (!install.canSelfUpdate) {
    return {
      ok: false,
      command: install.command,
      message: `Luci is running from a local development checkout. Pull the latest repository changes or install globally with \`${install.command}\`.`
    };
  }

  const runner = options.runner ?? defaultUpgradeRunner;
  const targetVersion = plainVersion(options.targetVersion);
  const spec = targetVersion ? `@luci-dev/cli@${targetVersion}` : '@luci-dev/cli@latest';
  const [cmd, args] = install.kind === 'pnpm'
    ? ['pnpm', ['add', '-g', spec]]
    : ['npm', ['install', '-g', spec]];

  let res = runner(cmd, args);
  if ((res.error || res.status !== 0) && install.kind === 'npm') {
    let retryArgs = args;
    const firstErr = `${res.error?.message ?? ''}\n${res.stderr}\n${res.stdout}`;
    if (/\bETARGET\b|No matching version found/i.test(firstErr)) {
      retryArgs = [...retryArgs, '--prefer-online'];
      res = runner(cmd, retryArgs);
    }
    if (res.error || res.status !== 0) {
      const nextErr = `${res.error?.message ?? ''}\n${res.stderr}\n${res.stdout}`;
      if (isLuciBinEexist(nextErr)) {
        retryArgs = [...retryArgs, '--force'];
        res = runner(cmd, retryArgs);
      }
    }
  }
  if (res.error || res.status !== 0) {
    const detail = (res.error?.message || res.stderr || res.stdout || `exit code ${res.status ?? 'unknown'}`).trim();
    return {
      ok: false,
      command: install.command,
      message: `Could not update automatically. Run \`${install.command}\` in your terminal.`,
      error: detail.slice(0, 400)
    };
  }

  clearUpdateCache(options.homeDir);
  return {
    ok: true,
    command: install.command,
    updatedTo: targetVersion,
    message: targetVersion
      ? `Updated Luci CLI to ${targetVersion}. Restart \`luci serve\` if it is running.`
      : 'Updated Luci CLI to the latest version. Restart `luci serve` if it is running.'
  };
}
