import fs from 'node:fs';
import path from 'node:path';
import {
  detectProject,
  ensureLocalDir,
  inspectAgentHooks,
  isBlinkAgent,
  isBlinkSupportedStack,
  resolveBlinkHookFile,
  sharedComponentUsage,
  writeAtomic
} from '@luci-dev/brain';
import {
  BLINK_GUARD_MARGIN_MS,
  BLINK_SCAN_CACHE_MS,
  blinkEditRecordSchema,
  blinkSummarySchema,
  isBlinkShellRecord,
  isSameBlinkSession,
  isSharedFile,
  isTextFileEdit,
  matchesSharedResourceConvention,
  normalizeProjectPath,
  type BlinkContextGetResponse,
  type BlinkContextPostRequest,
  type BlinkContextPostResponse,
  type BlinkEditRecord,
  type BlinkRecordsResponse,
  type BlinkSummary
} from '@luci-dev/format/capture';

export type { BlinkEditRecord } from '@luci-dev/format/capture';

export const MAX_SCAN_FILES = 600;
export const GUARD_MARGIN_MS = BLINK_GUARD_MARGIN_MS;
export const PIECE_MAX_AGE_MS = 11 * 60 * 1000;
export const DEFAULT_TRIM_LINE_THRESHOLD = 50;
export const DEFAULT_TRIM_BYTES = 64 * 1024;
export const BLINK_SUMMARY_FILE = 'blink.json';
export const EDITED_FILES_FILE = 'edited-files.jsonl';
/** Most records one poll returns, newest last. */
export const BLINK_POLL_MAX_RECORDS = 100;
const PIECE_FILE_RE = /^edited-files\.(\d+)-(\d+)(?:-(\d+))?\.jsonl$/;

export const BLINK_SCAN_IGNORE_DIRS = new Set([
  'node_modules',
  '.luci',
  'dist',
  'graphify-out',
  '.git',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.output'
]);

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SOURCE_IMPORT_SCAN_RE = /\.(?:[cm]?[jt]sx?)$/i;
const CSS_IMPORT_RE = /(?:import\s+(?:[^'"]*\s+from\s+)?|import\s*\(|require\s*\()\s*['"]([^'"]+\.(?:css|scss|sass|less))(?:\?[^'"]*)?['"]/g;

export interface BlinkEditReaderOptions {
  now?: () => number;
  trimLineThreshold?: number;
  trimBytes?: number;
  maxMemoryRecords?: number;
  maxRenameRetries?: number;
  renameBackoffMs?: number;
  renameFn?: (from: string, to: string) => void;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface BlinkGuardOptions extends BlinkEditReaderOptions {
  maxScanFiles?: number;
  statFn?: (fullPath: string) => fs.Stats;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function hasDotDotSegment(p: string): boolean {
  return p.split(/[\\/]+/).some(seg => seg === '..');
}

/**
 * Normalize a Vite URL, `/@fs/` path, or OS path to a `/` project-relative path,
 * or return null for virtual modules, external origins, ignored dirs, or outside-project paths.
 */
export function toProjectRelativeBlinkPath(projectDir: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(?:data|blob|about):/i.test(trimmed)) return null;
  if (trimmed.includes('\0')) return null;

  let candidate = trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const u = new URL(candidate);
      const host = u.hostname.toLowerCase();
      if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && !host.endsWith('.localhost')) {
        return null;
      }
      if (hasDotDotSegment(u.pathname)) return null;
      candidate = decodeURIComponent(u.pathname);
    } catch {
      return null;
    }
  } else {
    candidate = candidate.replace(/[?#].*$/, '');
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      // keep raw path if not URI-encoded
    }
  }

  if (candidate.includes('\0') || hasDotDotSegment(candidate)) return null;

  if (
    candidate.startsWith('/@vite/')
    || candidate.startsWith('/@react-refresh')
    || candidate.startsWith('/@id/')
    || candidate.startsWith('@vite/')
    || candidate.startsWith('@react-refresh')
    || candidate.startsWith('@id/')
  ) {
    return null;
  }

  const isWinRoot = /^[A-Za-z]:[\\/]/.test(projectDir);

  if (candidate.startsWith('/@fs/')) {
    const fsTarget = candidate.slice(4).replace(/^\/([A-Za-z]:)/, '$1');
    if (hasDotDotSegment(fsTarget)) return null;
    if (isWinRoot && !/^[A-Za-z]:[\\/]/.test(fsTarget)) return null;
    if (!isWinRoot && /^[A-Za-z]:[\\/]/.test(fsTarget)) return null;
    const rel = resolveBlinkHookFile(projectDir, fsTarget);
    if (!rel || hasDotDotSegment(rel)) return null;
    return isUnsafeOrIgnoredRelPath(rel) ? null : rel;
  }

  // Absolute filesystem path (Windows drive or POSIX root when matching projectDir)
  if (/^[A-Za-z]:[\\/]/.test(candidate)) {
    const rel = resolveBlinkHookFile(projectDir, candidate);
    if (!rel || hasDotDotSegment(rel)) return null;
    return isUnsafeOrIgnoredRelPath(rel) ? null : rel;
  }
  if (candidate.startsWith('/') && path.isAbsolute(projectDir) && !isWinRoot) {
    const rel = resolveBlinkHookFile(projectDir, candidate);
    if (rel) {
      if (hasDotDotSegment(rel)) return null;
      return isUnsafeOrIgnoredRelPath(rel) ? null : rel;
    }
  }

  const norm = normalizeProjectPath(candidate);
  if (!norm || hasDotDotSegment(norm)) return null;
  const resolved = resolveBlinkHookFile(projectDir, norm);
  if (!resolved || hasDotDotSegment(resolved)) return null;
  return isUnsafeOrIgnoredRelPath(resolved) ? null : resolved;
}

function isUnsafeOrIgnoredRelPath(rel: string): boolean {
  const parts = rel.split('/');
  return parts.some(p => {
    if (!p || p.includes(':') || /~\d+/.test(p) || p.endsWith('.') || p.endsWith(' ')) {
      return true;
    }
    return BLINK_SCAN_IGNORE_DIRS.has(p.toLowerCase());
  });
}

function isCanonicalPathInsideProject(
  projectReal: string,
  candidateReal: string,
  allowEqual = false
): boolean {
  const isWin = process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(projectReal);
  const pMod = isWin ? path.win32 : path.posix;
  const normRoot = pMod.resolve(projectReal);
  const normCandidate = pMod.resolve(candidateReal);
  const cmpRoot = isWin ? normRoot.toLowerCase() : normRoot;
  const cmpCandidate = isWin ? normCandidate.toLowerCase() : normCandidate;
  const rel = pMod.relative(cmpRoot, cmpCandidate);
  if (!rel || rel === '.') return allowEqual;
  if (rel === '..' || rel.startsWith(`..${pMod.sep}`) || pMod.isAbsolute(rel)) {
    return false;
  }
  const slashRel = rel.split(pMod.sep).join('/');
  return !isUnsafeOrIgnoredRelPath(slashRel);
}

/**
 * True when `fullPath` (or its deepest existing ancestor when missing) resolves via `fs.realpathSync`
 * inside `projectReal` and outside ignored directories. Broken symlinks and links pointing outside return false.
 */
function isInsideProjectReal(projectReal: string, fullPath: string): boolean {
  try {
    const real = fs.realpathSync(fullPath);
    return isCanonicalPathInsideProject(projectReal, real, false);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return true;
    }
    try {
      if (fs.lstatSync(fullPath).isSymbolicLink()) return false;
    } catch {
      // Missing target (not a broken symlink); fall through to ancestor check
    }
    let cur = path.dirname(fullPath);
    while (true) {
      try {
        const ancReal = fs.realpathSync(cur);
        return isCanonicalPathInsideProject(projectReal, ancReal, true);
      } catch (ancErr) {
        const ancCode = (ancErr as NodeJS.ErrnoException).code;
        if (ancCode !== 'ENOENT' && ancCode !== 'ENOTDIR') return true;
        const parent = path.dirname(cur);
        if (parent === cur) return false;
        cur = parent;
      }
    }
  }
}

function parseJsonlRecords(content: string, projectDir: string): BlinkEditRecord[] {
  const out: BlinkEditRecord[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') continue;
      // Records from before the hooks had phases were all made after an edit
      const record = blinkEditRecordSchema.safeParse({ ...parsed, phase: parsed['phase'] ?? 'post' });
      if (!record.success) continue;
      if (record.data.phase === 'stop' || record.data.phase === 'gate' || isBlinkShellRecord(record.data)) {
        delete record.data.file;
        out.push(record.data);
        continue;
      }
      const file = record.data.file ? toProjectRelativeBlinkPath(projectDir, record.data.file) : null;
      if (!file) continue;
      out.push({ ...record.data, file });
    } catch {
      // Ignore malformed or partial concurrent lines
    }
  }
  return out;
}

async function renameWithWindowsRetry(
  from: string,
  to: string,
  options: BlinkEditReaderOptions
): Promise<'ok' | 'missing' | 'failed'> {
  const renameFn = options.renameFn ?? fs.renameSync;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const maxRetries = options.maxRenameRetries ?? 4;
  const baseBackoff = options.renameBackoffMs ?? 15;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      renameFn(from, to);
      return 'ok';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return 'missing';
      if (code && RETRYABLE_RENAME_CODES.has(code) && attempt < maxRetries) {
        await sleepFn(baseBackoff * (attempt + 1));
        continue;
      }
      return 'failed';
    }
  }
  return 'failed';
}

function uniquePiecePath(localDir: string, nowMs: number): string {
  const base = path.join(localDir, `edited-files.${nowMs}-${process.pid}.jsonl`);
  if (!fs.existsSync(base)) return base;
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(localDir, `edited-files.${nowMs}-${process.pid}-${i}.jsonl`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(localDir, `edited-files.${nowMs}-${process.pid}-${Date.now()}.jsonl`);
}

/**
 * Non-rewriting edit-record reader (plan §3.2.2):
 * - Reads `edited-files.jsonl` and piece files directly without renaming on every read.
 * - Renames `edited-files.jsonl` -> `edited-files.<timestamp>-<pid>.jsonl` ONLY when trimming.
 * - Retries Windows rename locks (`EPERM`, `EBUSY`, `EACCES`) and fails closed on exhaustion.
 * - Deletes pieces ONLY when newest record AND `mtimeMs` > 11 minutes AND no record >= `oldestTabBaselineAt - 1000`.
 * - "Last 50" in-memory trim never drops any record >= `oldestTabBaselineAt - 1000`.
 */
export async function readBlinkEditRecords(
  projectDir: string,
  oldestTabBaselineAt: number,
  options: BlinkEditReaderOptions = {}
): Promise<{ ok: true; records: BlinkEditRecord[]; trimmedToPiece: boolean } | { ok: false; guardError: true }> {
  const localDir = path.join(projectDir, '.luci', 'local');
  if (!fs.existsSync(localDir)) {
    return { ok: true, records: [], trimmedToPiece: false };
  }

  const nowMs = (options.now ?? Date.now)();
  const trimLines = options.trimLineThreshold ?? DEFAULT_TRIM_LINE_THRESHOLD;
  const trimBytes = options.trimBytes ?? DEFAULT_TRIM_BYTES;
  const maxMemory = options.maxMemoryRecords ?? 50;
  const activePath = path.join(localDir, EDITED_FILES_FILE);

  let trimmedToPiece = false;
  if (fs.existsSync(activePath)) {
    try {
      const stat = fs.statSync(activePath);
      const raw = fs.readFileSync(activePath, 'utf8');
      const lineCount = raw.split(/\r?\n/).filter(l => l.trim().length > 0).length;
      if (lineCount > trimLines || stat.size > trimBytes) {
        const piecePath = uniquePiecePath(localDir, nowMs);
        const renameOutcome = await renameWithWindowsRetry(activePath, piecePath, options);
        if (renameOutcome === 'failed') {
          return { ok: false, guardError: true };
        }
        trimmedToPiece = renameOutcome === 'ok';
      }
    } catch {
      return { ok: false, guardError: true };
    }
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(localDir);
  } catch {
    return { ok: false, guardError: true };
  }

  const allRecords: BlinkEditRecord[] = [];
  const cutoffMs = oldestTabBaselineAt - GUARD_MARGIN_MS;

  for (const name of entries) {
    if (!PIECE_FILE_RE.test(name)) continue;
    const pieceFull = path.join(localDir, name);
    try {
      const st = fs.statSync(pieceFull);
      const raw = fs.readFileSync(pieceFull, 'utf8');
      const recs = parseJsonlRecords(raw, projectDir);
      const newestRecordAt = recs.reduce((max, r) => (r.serverAt > max ? r.serverAt : max), 0);
      const recordAgeOk = nowMs - newestRecordAt > PIECE_MAX_AGE_MS;
      const mtimeAgeOk = nowMs - st.mtimeMs > PIECE_MAX_AGE_MS;
      const olderThanOldestTab = newestRecordAt < cutoffMs;
      if (recordAgeOk && mtimeAgeOk && olderThanOldestTab) {
        try {
          // Without this record an older result would look like it covers the edit or the command
          const saved = readBlinkSummary(localDir);
          if (saved && !saved.preview && Date.parse(saved.updatedAt) < Math.max(newestEditAt(recs), newestCommandAt(recs))) {
            writeAtomic(path.join(localDir, BLINK_SUMMARY_FILE), `${JSON.stringify({ ...saved, preview: true }, null, 2)}\n`);
          }
          fs.rmSync(pieceFull, { force: true });
        } catch {
          // Best-effort deletion; leave intact if locked
        }
        continue;
      }
      allRecords.push(...recs);
    } catch {
      return { ok: false, guardError: true };
    }
  }

  if (fs.existsSync(activePath)) {
    try {
      const activeRaw = fs.readFileSync(activePath, 'utf8');
      allRecords.push(...parseJsonlRecords(activeRaw, projectDir));
    } catch {
      return { ok: false, guardError: true };
    }
  }

  allRecords.sort((a, b) => a.serverAt - b.serverAt);
  const kept = allRecords.length <= maxMemory
    ? allRecords
    : allRecords.filter((r, idx) => idx >= allRecords.length - maxMemory || r.serverAt >= cutoffMs);

  return { ok: true, records: kept, trimmedToPiece };
}

const recordCache = new Map<string, { signature: string; records: BlinkEditRecord[] }>();

/**
 * The newest edit records, for the page's poll and the check before a quiet refresh: never renames or
 * deletes a file, and reads them again only when one changed. Null when they couldn't be read just now.
 */
export function readBlinkEditRecordsCached(projectDir: string): BlinkEditRecord[] | null {
  const localDir = path.join(projectDir, '.luci', 'local');
  try {
    const names = fs.readdirSync(localDir).filter(n => n === EDITED_FILES_FILE || PIECE_FILE_RE.test(n)).sort();
    const signature = names.map(n => {
      const st = fs.statSync(path.join(localDir, n));
      return `${n}:${st.size}:${st.mtimeMs}`;
    }).join('|');
    const cached = recordCache.get(localDir);
    if (cached?.signature === signature) return cached.records;
    // A half-written last line doesn't parse; it changes the file's size, so the next read has it
    const sorted = names
      .flatMap(n => parseJsonlRecords(fs.readFileSync(path.join(localDir, n), 'utf8'), projectDir))
      .sort((a, b) => a.serverAt - b.serverAt);
    const nonShell = sorted.filter(r => !isBlinkShellRecord(r)).slice(-BLINK_POLL_MAX_RECORDS);
    const latestShellBySession = new Map<string, BlinkEditRecord>();
    for (const r of sorted) {
      if (isBlinkShellRecord(r)) latestShellBySession.set(r.session ?? '', r);
    }
    const records = [...nonShell, ...latestShellBySession.values()].sort((a, b) => a.serverAt - b.serverAt);
    recordCache.set(localDir, { signature, records });
    return records;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}

/** Build the `GET /blink/records` payload, polled by an open tab. */
export function getBlinkRecords(projectDir: string, now: () => number = Date.now): BlinkRecordsResponse {
  return { serverNow: now(), records: readBlinkEditRecordsCached(projectDir) ?? [] };
}

interface ProjectScanResult {
  guardError: boolean;
  sharedCandidates: Set<string>;
  multiImportedStylesheets: Set<string>;
  singleComponentStylesheets: Set<string>;
  singleComponentSheetImporters: Map<string, string>;
}

function readHtmlEntryScripts(projectDir: string, projectReal: string): Set<string> {
  const out = new Set<string>();
  const htmlPath = path.join(projectDir, 'index.html');
  if (!fs.existsSync(htmlPath) || !isInsideProjectReal(projectReal, htmlPath)) return out;
  try {
    const html = fs.readFileSync(htmlPath, 'utf8');
    for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*['"]([^'"]+)['"]/gi)) {
      const src = m[1];
      if (!src) continue;
      const rel = toProjectRelativeBlinkPath(projectDir, src);
      if (rel && isInsideProjectReal(projectReal, path.join(projectDir, rel))) out.add(rel);
    }
  } catch {
    // Ignore unreadable index.html
  }
  return out;
}

function isEntryScriptFile(rel: string, htmlEntries: ReadonlySet<string>): boolean {
  if (htmlEntries.has(rel)) return true;
  if (/(?:^|\/)main\.[cm]?[jt]sx?$/i.test(rel)) return true;
  if (/^(?:src\/)?(?:index|entry(?:-[^/]+)?)\.[cm]?[jt]sx?$/i.test(rel)) return true;
  return false;
}

function scanProjectForBlinkGuard(
  projectDir: string,
  projectReal: string,
  maxScanFiles: number,
  statFn: (fullPath: string) => fs.Stats
): ProjectScanResult {
  const sharedCandidates = new Set<string>();
  const stylesheetImporters = new Map<string, Set<string>>();
  const htmlEntries = readHtmlEntryScripts(projectDir, projectReal);
  let scanned = 0;

  const walk = (dir: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (BLINK_SCAN_IGNORE_DIRS.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isInsideProjectReal(projectReal, full)) continue;
        if (!walk(full)) return false;
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isInsideProjectReal(projectReal, full)) continue;
      scanned += 1;
      if (scanned > maxScanFiles) return false;

      const rel = normalizeProjectPath(path.relative(projectDir, full));
      if (!rel || isUnsafeOrIgnoredRelPath(rel)) continue;

      try {
        statFn(full);
      } catch {
        return false;
      }

      if (matchesSharedResourceConvention(rel)) {
        sharedCandidates.add(rel);
      }

      if (SOURCE_IMPORT_SCAN_RE.test(entry.name)) {
        try {
          const text = fs.readFileSync(full, 'utf8');
          for (const match of text.matchAll(CSS_IMPORT_RE)) {
            const spec = match[1];
            if (!spec || !spec.startsWith('.')) continue;
            const resolvedCss = path.resolve(dir, spec);
            const relCss = resolveBlinkHookFile(projectDir, resolvedCss);
            if (!relCss || isUnsafeOrIgnoredRelPath(relCss)) continue;
            if (!isInsideProjectReal(projectReal, resolvedCss)) continue;
            const importers = stylesheetImporters.get(relCss) ?? new Set<string>();
            importers.add(rel);
            stylesheetImporters.set(relCss, importers);
          }
        } catch {
          return false;
        }
      }
    }
    return true;
  };

  if (!walk(projectDir)) {
    return {
      guardError: true,
      sharedCandidates: new Set(),
      multiImportedStylesheets: new Set(),
      singleComponentStylesheets: new Set(),
      singleComponentSheetImporters: new Map()
    };
  }

  const multiImportedStylesheets = new Set<string>();
  const singleComponentStylesheets = new Set<string>();
  const singleComponentSheetImporters = new Map<string, string>();
  for (const [cssRel, importers] of stylesheetImporters) {
    const importsFromEntryOrShared = [...importers].some(
      imp => isEntryScriptFile(imp, htmlEntries) || matchesSharedResourceConvention(imp)
    );
    if (matchesSharedResourceConvention(cssRel) || importers.size >= 2 || importsFromEntryOrShared) {
      multiImportedStylesheets.add(cssRel);
      sharedCandidates.add(cssRel);
    } else if (importers.size === 1) {
      const [onlyImporter] = importers;
      singleComponentStylesheets.add(cssRel);
      if (onlyImporter) singleComponentSheetImporters.set(cssRel, onlyImporter);
    }
  }

  return { guardError: false, sharedCandidates, multiImportedStylesheets, singleComponentStylesheets, singleComponentSheetImporters };
}

const scanCache = new Map<string, { at: number; result: ProjectScanResult }>();

/** The project scan, reused for a few seconds by the checks before quiet refreshes. */
function scanProjectReusingRecent(
  projectDir: string,
  projectReal: string,
  maxScanFiles: number,
  statFn: (fullPath: string) => fs.Stats,
  reuse: boolean
): ProjectScanResult {
  const key = `${projectReal}\0${maxScanFiles}`;
  const cached = scanCache.get(key);
  if (reuse && cached && Date.now() - cached.at < BLINK_SCAN_CACHE_MS) return cached.result;
  const result = scanProjectForBlinkGuard(projectDir, projectReal, maxScanFiles, statFn);
  if (result.guardError) scanCache.delete(key);
  else scanCache.set(key, { at: Date.now(), result });
  return result;
}

/** Build the `GET /blink/context` payload when a tab baseline settles. */
export function getBlinkContext(projectDir: string, now: () => number = Date.now): BlinkContextGetResponse {
  const info = detectProject(projectDir);
  const blinkHooks = inspectAgentHooks(projectDir, { kinds: ['blink'] });
  const agents = blinkHooks.installed.filter(a => isBlinkAgent(a));
  return {
    serverBaselineAt: now(),
    framework: info.framework,
    buildSystem: info.buildSystem,
    supported: isBlinkSupportedStack(info),
    editTracking: {
      active: agents.length > 0,
      agents,
      // An installed agent has all three edit-tracking hooks, including Stop
      turnEnd: agents.length > 0,
      gateStop: inspectAgentHooks(projectDir, { kinds: ['gate'] }).installed.includes('claude')
    }
  };
}

/** Evaluate edit records + bounded human-edit guard for `POST /blink/context`. */
export async function evaluateBlinkContext(
  projectDir: string,
  req: BlinkContextPostRequest,
  options: BlinkGuardOptions = {}
): Promise<BlinkContextPostResponse> {
  const quiet = req.mode === 'quiet';
  // Taken before looking, so an edit made while looking is caught by the next check
  const serverNow = (options.now ?? Date.now)();
  const blinkHooks = inspectAgentHooks(projectDir, { kinds: ['blink'] });
  const editTrackingActive = blinkHooks.installed.some(a => isBlinkAgent(a));
  const thresholdMs = req.baselineAt - GUARD_MARGIN_MS;

  let records: BlinkEditRecord[] | null;
  if (quiet) {
    records = readBlinkEditRecordsCached(projectDir);
  } else {
    const read = await readBlinkEditRecords(projectDir, req.oldestTabBaselineAt, options);
    records = read.ok ? read.records : null;
  }
  const cycleRecords = (records ?? []).filter(r => r.serverAt >= thresholdMs);

  const respond = (fields: Partial<BlinkContextPostResponse>): BlinkContextPostResponse => ({
    editedFiles: [],
    externalEditedFiles: [],
    sharedFileEdited: null,
    singleComponentStylesheets: [],
    singleComponentSheetImporters: {},
    noRecords: false,
    guardError: false,
    editTrackingActive,
    ...fields,
    // Unreadable records aren't sent as an empty list: the page keeps the ones it has
    ...(quiet ? { serverNow, ...(records ? { records: cycleRecords } : {}) } : {})
  });

  if (records === null) return respond({ guardError: true });

  let projectReal: string;
  try {
    projectReal = fs.realpathSync(projectDir);
  } catch {
    return respond({ guardError: true });
  }

  const filterRealInside = (files: string[]): string[] =>
    files.filter(rel => isInsideProjectReal(projectReal, path.join(projectDir, rel)));
  const toRealFiles = (urls: readonly string[]): string[] => filterRealInside(
    [...new Set(urls.map(u => toProjectRelativeBlinkPath(projectDir, u)).filter((f): f is string => Boolean(f)))]
  );

  // Only a record made after the edit names a file the agent edited
  const until = req.until ?? Number.POSITIVE_INFINITY;
  const fileRecords = cycleRecords
    .map(r => ({ phase: r.phase, serverAt: r.serverAt, file: normalizeProjectPath(r.file ?? '') }))
    .filter(r => r.file);
  const editedFiles = filterRealInside(
    [...new Set(fileRecords.filter(r => r.phase === 'post' && r.serverAt <= until).map(r => r.file))]
  );
  const editedSet = new Set(editedFiles);
  // The agent's next turn: neither this turn's edit nor a change from outside the agent
  const laterFiles = new Set(fileRecords.filter(r => r.serverAt > until).map(r => r.file));

  const statFn = options.statFn ?? fs.statSync;
  const maxScanFiles = options.maxScanFiles ?? MAX_SCAN_FILES;
  const scan = scanProjectReusingRecent(projectDir, projectReal, maxScanFiles, statFn, quiet);
  if (scan.guardError) return respond({ editedFiles, guardError: true });

  const hmrFiles = toRealFiles(req.hmrUrls ?? []);
  const stylesheetFiles = toRealFiles(req.loadedStylesheets);
  const ownerFiles = toRealFiles(req.ownerFiles);
  const ownerSet = new Set(ownerFiles);

  const sharedCandidates = new Set<string>(scan.sharedCandidates);
  for (const sheet of stylesheetFiles) {
    if (!scan.singleComponentStylesheets.has(sheet) && !ownerSet.has(sheet)) {
      sharedCandidates.add(sheet);
    }
  }

  const filesToStat = new Set<string>([
    ...hmrFiles,
    ...stylesheetFiles,
    ...ownerFiles,
    ...sharedCandidates
  ]);
  // A loaded module may not be a file of its own, and a declined edit may name a file never created
  const mayBeMissing = new Set<string>(
    [...toRealFiles(req.loadedModules ?? []), ...fileRecords.filter(r => r.phase === 'pre').map(r => r.file)]
      .filter(rel => !filesToStat.has(rel) && isInsideProjectReal(projectReal, path.join(projectDir, rel)))
  );

  const diskChanged = new Set<string>();
  const diskMtimeByFile = new Map<string, number>();
  for (const rel of [...filesToStat, ...mayBeMissing]) {
    const full = path.join(projectDir, rel);
    if (!isInsideProjectReal(projectReal, full)) continue;
    let st: fs.Stats;
    try {
      st = statFn(full);
    } catch (err) {
      if (mayBeMissing.has(rel) && (err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return respond({ editedFiles, guardError: true });
    }
    if (st.mtimeMs > thresholdMs) {
      diskChanged.add(rel);
      diskMtimeByFile.set(rel, st.mtimeMs);
    }
  }

  const externalEditedFiles = [...diskChanged].filter(f => !editedSet.has(f) && !laterFiles.has(f));
  const shellRecords = cycleRecords.filter(r => isBlinkShellRecord(r) && r.serverAt <= until);
  const stopRecords = cycleRecords.filter(r => r.phase === 'stop');
  const commandEditedFiles = externalEditedFiles.filter(file => {
    const mtimeMs = diskMtimeByFile.get(file);
    if (mtimeMs === undefined) return false;
    return shellRecords.some(s =>
      s.serverAt <= mtimeMs
      && !stopRecords.some(stop => isSameBlinkSession(s, stop) && stop.serverAt >= s.serverAt && stop.serverAt <= mtimeMs)
    );
  });
  const sharedCtx = {
    trackedOwnerFiles: ownerSet,
    singleComponentStylesheets: scan.singleComponentStylesheets
  };

  let sharedFileEdited: string | null = null;
  for (const file of [...editedFiles, ...externalEditedFiles]) {
    if (isSharedFile(file, sharedCtx) || scan.multiImportedStylesheets.has(file)) {
      sharedFileEdited = file;
      break;
    }
  }

  const singleComponentSheetImporters = Object.fromEntries(
    [...scan.singleComponentSheetImporters.entries()].sort(([a], [b]) => a.localeCompare(b))
  );

  // The number for "This changed because Card is used in 2 places.", when it is certain
  const sharedComponentCounts = quiet || sharedFileEdited ? {} : sharedComponentUsage(projectDir, [
    ...editedFiles,
    ...editedFiles.flatMap(f => scan.singleComponentSheetImporters.get(f) ?? [])
  ]);

  return respond({
    editedFiles,
    externalEditedFiles,
    ...(commandEditedFiles.length > 0 ? { commandEditedFiles } : {}),
    sharedFileEdited,
    singleComponentStylesheets: [...scan.singleComponentStylesheets].sort(),
    singleComponentSheetImporters,
    ...(Object.keys(sharedComponentCounts).length > 0 ? { sharedComponentCounts } : {}),
    // A file changed with no record is reported as changed outside the agent instead
    noRecords: editTrackingActive && editedFiles.length === 0 && externalEditedFiles.length === 0
  });
}
function readBlinkSummary(localDir: string): BlinkSummary | null {
  try {
    return blinkSummarySchema.parse(JSON.parse(fs.readFileSync(path.join(localDir, BLINK_SUMMARY_FILE), 'utf8')));
  } catch {
    return null;
  }
}

const newestCommandAt = (records: readonly BlinkEditRecord[]): number =>
  records.reduce((max, r) => (isBlinkShellRecord(r) ? Math.max(max, r.serverAt) : max), 0);

const newestEditAt = (records: readonly BlinkEditRecord[]): number =>
  records.reduce((max, r) => (r.phase === 'post' && r.file && !isTextFileEdit(r) ? Math.max(max, r.serverAt) : max), 0);

function lastSavedEditAt(projectDir: string, localDir: string): number {
  try {
    return Math.max(0, ...fs.readdirSync(localDir)
      .filter(name => name === EDITED_FILES_FILE || PIECE_FILE_RE.test(name))
      .map(name => newestEditAt(parseJsonlRecords(fs.readFileSync(path.join(localDir, name), 'utf8'), projectDir))));
  } catch {
    // Not known: the saved result may be from before an edit
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Write the short Blink summary (at most 20 findings, no raw baselines) atomically to `.luci/local/blink.json`.
 * Every open page saves here: one with less to report doesn't replace another page's result for the same edits.
 */
export function writeBlinkSummary(projectDir: string, summary: BlinkSummary): string {
  const parsed = blinkSummarySchema.parse(summary);
  const localDir = ensureLocalDir(projectDir);
  const target = path.join(localDir, BLINK_SUMMARY_FILE);
  const saved = readBlinkSummary(localDir);
  const urgency = (s: BlinkSummary) => (s.counts.sideEffects > 0 ? 2 : s.counts.notChecked > 0 ? 1 : 0);
  if (saved && !saved.preview && saved.pageUrl !== parsed.pageUrl && urgency(saved) > urgency(parsed)) {
    const savedAt = Date.parse(saved.updatedAt);
    if (savedAt >= lastSavedEditAt(projectDir, localDir) && savedAt <= Date.now()) return target;
  }
  writeAtomic(target, `${JSON.stringify(parsed, null, 2)}\n`);
  return target;
}
