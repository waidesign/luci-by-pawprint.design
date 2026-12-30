/**
 * Agent gate engine & hook installer for On spec (v0.7, Brief 01 req. 9-14).
 *
 * Public claim everywhere: "Enforced in Claude Code, best effort elsewhere."
 * - Claude Code: .claude/settings.json hooks.Stop (exit 2 + stderr blocks; exit 0 allows stop)
 * - Cursor (best effort): .cursor/hooks.json version 1, hooks.stop with loop_limit 2 (stdout JSON, exit 0)
 * - Codex CLI (best effort): .codex/hooks.json hooks.Stop (exit 2 + stderr)
 * - Cross-platform runner: writes .luci/hooks/on-spec-gate.mjs (committed in git) invoked via `node`,
 *   avoiding Windows PowerShell execution-policy blocks and missing global PATH entries.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  MEMORY_FILES,
  PRODUCT,
  oneLine,
  stripBom,
  type AgentId
} from '@luci-dev/format';
import {
  BLINK_PRE_HOOK_TIMEOUT_S,
  MAX_AUTO_FIX_ROUNDS,
  blinkConfigSchema,
  formatAgentSummaryLine,
  formatDriftDetail,
  onSpecConfigSchema,
  type BlinkConfig,
  type BlinkEditRecord,
  type OnSpecConfig,
  type SpecComponent,
  type SpecTaskState
} from '@luci-dev/format/capture';
import { isRecord } from '../fs/readJson.js';
import { ensureLuciIgnore, memoryDir, readBrainJsonObject } from '../layout/brainLayout.js';
import { writeAtomic } from '../feedback/feedbackStore.js';
import { SpecStore, normalizeRuleKey } from '../design/specStore.js';
import { readGateTurn } from './gateTurn.js';

export const GATE_AGENTS = ['claude', 'cursor', 'codex'] as const;
export type GateAgent = (typeof GATE_AGENTS)[number];

export const HOOK_KINDS = ['gate', 'blink'] as const;
export type HookKind = (typeof HOOK_KINDS)[number];

/** Agents that support Blink edit-tracking hooks in Milestone 1 (Claude Code only). */
export const BLINK_AGENTS = ['claude'] as const;
export type BlinkAgent = (typeof BLINK_AGENTS)[number];
export const BLINK_UNSUPPORTED_AGENTS: readonly AgentId[] = ['cursor', 'copilot', 'gemini'];

export const GATE_SHIM_FILE = 'on-spec-gate.mjs';
export const LEGACY_GATE_SHIM_REL = `${PRODUCT.projectDir}/${MEMORY_FILES.local}/${GATE_SHIM_FILE}`;
export const GATE_SHIM_REL = `${PRODUCT.projectDir}/${MEMORY_FILES.hooks}/${GATE_SHIM_FILE}`;

/** What `luci init` and `luci doctor` say after refreshing an old gate script. */
export const GATE_SHIM_UPDATED = `Updated Luci's hook script: ${GATE_SHIM_REL}.`;

export const BLINK_SHIM_FILE = 'blink-hook.mjs';
export const BLINK_SHIM_REL = `${PRODUCT.projectDir}/${MEMORY_FILES.hooks}/${BLINK_SHIM_FILE}`;
export const BLINK_POST_TOOL_MATCHER = 'Edit|Write|NotebookEdit';
export const BLINK_PRE_TOOL_MATCHER = 'Edit|Write|NotebookEdit|Bash|PowerShell';
/** Edit tracking needs all three: a record before each edit, one after it, and one when the turn ends. */
export const BLINK_HOOK_PHASES = ['pre', 'post', 'stop'] as const;
export type BlinkHookPhase = (typeof BLINK_HOOK_PHASES)[number];
export const BLINK_HOOK_EVENTS = { pre: 'PreToolUse', post: 'PostToolUse', stop: 'Stop' } as const;
export const EDITED_FILES_REL = `${PRODUCT.projectDir}/${MEMORY_FILES.local}/edited-files.jsonl`;

/** How long the gate waits for a check newer than the agent's last edit. Luci's Stop hook itself stops at 15 s. */
export const GATE_CHECK_WAIT_MS = 8_000;
/**
 * Every open page has checked its drift again this long after an edit: 2 s without a hot reload, up to 1 s more
 * in a hidden tab (its timers run once a second), and the check.
 */
const GATE_RECHECK_WAIT_MS = 3_500;
export const GATE_CHECK_POLL_MS = 200;
/** What Claude Code shows the person when no such check came in time. */
export const GATE_NOT_CHECKED_MESSAGE = "On spec didn't check your agent's last edit. Open the page to check it.";

export const DEFAULT_ON_SPEC_CONFIG: Required<OnSpecConfig> = {
  blockDone: true,
  hoverBadge: false
};

export function isGateAgent(value: string): value is GateAgent {
  return (GATE_AGENTS as readonly string[]).includes(value);
}

export function isBlinkAgent(value: string): value is BlinkAgent {
  return (BLINK_AGENTS as readonly string[]).includes(value);
}

/** Map an AgentId (e.g. 'claudeCode') or CLI GateAgent ('claude') to a GateAgent, or null if unsupported. */
export function toGateAgent(agent: AgentId | GateAgent | string): GateAgent | null {
  if (agent === 'claudeCode' || agent === 'claude' || agent === 'claude-code') return 'claude';
  if (agent === 'cursor') return 'cursor';
  if (agent === 'codex') return 'codex';
  return null;
}

/** Map an AgentId or GateAgent to a BlinkAgent if edit tracking is supported for it, else null. */
export function toBlinkAgent(agent: AgentId | GateAgent | string): BlinkAgent | null {
  const g = toGateAgent(agent);
  return g && isBlinkAgent(g) ? g : null;
}

export function supportsEditTracking(agent: AgentId | GateAgent | string): boolean {
  return toBlinkAgent(agent) !== null;
}

/** Command installed in agent hook configs: always invokes Node on Luci's committed hook shim. */
export function gateHookCommand(agent: GateAgent): string {
  if (agent === 'claude') {
    return `node "\${CLAUDE_PROJECT_DIR}/${GATE_SHIM_REL}" --agent claude`;
  }
  return `node ${GATE_SHIM_REL} --agent ${agent}`;
}

/** Command installed for Blink edit-tracking hooks. `post` has no `--phase`, so installed settings don't churn. */
export function blinkHookCommand(agent: BlinkAgent = 'claude', phase: BlinkHookPhase = 'post'): string {
  const suffix = phase === 'post' ? '' : ` --phase ${phase}`;
  if (agent === 'claude') {
    return `node "\${CLAUDE_PROJECT_DIR}/${BLINK_SHIM_REL}" --agent claude${suffix}`;
  }
  return `node ${BLINK_SHIM_REL} --agent ${agent}${suffix}`;
}

export function isLuciBlinkCommand(cmd: unknown): boolean {
  return typeof cmd === 'string' && cmd.includes(BLINK_SHIM_FILE);
}

/** The phase a blink hook command records (no `--phase` means after the edit). */
export function blinkHookPhase(cmd: string): BlinkHookPhase {
  const match = /--phase\s+(pre|stop)\b/.exec(cmd);
  return match ? (match[1] as BlinkHookPhase) : 'post';
}

export function isLuciGateCommand(cmd: unknown, options?: { kinds?: readonly HookKind[] }): boolean {
  if (typeof cmd !== 'string') return false;
  const kinds = options?.kinds ?? HOOK_KINDS;
  const matchGate = kinds.includes('gate') && (cmd.includes(GATE_SHIM_FILE) || cmd.includes(`${PRODUCT.command} spec gate`));
  const matchBlink = kinds.includes('blink') && cmd.includes(BLINK_SHIM_FILE);
  return matchGate || matchBlink;
}

export function isLegacyLuciGateCommand(cmd: unknown): boolean {
  if (typeof cmd !== 'string') return false;
  const normalized = cmd.replace(/\\\\/g, '/').replace(/\\/g, '/');
  return normalized.includes(LEGACY_GATE_SHIM_REL);
}

/** Read On spec settings from .luci/brain.json, with defaults { blockDone: true, hoverBadge: false }. */
export function readOnSpecConfig(projectDir: string): Required<OnSpecConfig> {
  const obj = readBrainJsonObject(projectDir);
  if (!obj || !isRecord(obj['onSpec'])) return { ...DEFAULT_ON_SPEC_CONFIG };
  const parsed = onSpecConfigSchema.safeParse(obj['onSpec']);
  if (!parsed.success) return { ...DEFAULT_ON_SPEC_CONFIG };
  return {
    blockDone: parsed.data.blockDone ?? DEFAULT_ON_SPEC_CONFIG.blockDone,
    hoverBadge: parsed.data.hoverBadge ?? DEFAULT_ON_SPEC_CONFIG.hoverBadge
  };
}

/** Update On spec settings in .luci/brain.json without disturbing other keys. */
export function writeOnSpecConfig(projectDir: string, patch: Partial<OnSpecConfig>): Required<OnSpecConfig> {
  const brainPath = path.join(memoryDir(projectDir), MEMORY_FILES.brain);
  const existing = readBrainJsonObject(projectDir);
  if (!existing) {
    throw new Error(`No ${PRODUCT.projectDir}/${MEMORY_FILES.brain} in ${projectDir}. Run \`${PRODUCT.command} init\` first.`);
  }
  const current = readOnSpecConfig(projectDir);
  const next = onSpecConfigSchema.parse({
    blockDone: patch.blockDone ?? current.blockDone,
    hoverBadge: patch.hoverBadge ?? current.hoverBadge
  });
  const merged = { ...existing, onSpec: next };
  writeAtomic(brainPath, `${JSON.stringify(merged, null, 2)}\n`);
  return {
    blockDone: next.blockDone ?? DEFAULT_ON_SPEC_CONFIG.blockDone,
    hoverBadge: next.hoverBadge ?? DEFAULT_ON_SPEC_CONFIG.hoverBadge
  };
}

/** Read Blink settings from .luci/brain.json (editTracking undefined means not decided). */
export function readBlinkConfig(projectDir: string): BlinkConfig {
  const obj = readBrainJsonObject(projectDir);
  if (!obj || !isRecord(obj['blink'])) return {};
  const parsed = blinkConfigSchema.safeParse(obj['blink']);
  if (!parsed.success) return {};
  return {
    ...(parsed.data.editTracking !== undefined ? { editTracking: parsed.data.editTracking } : {})
  };
}

/** Update Blink settings in .luci/brain.json without disturbing other keys. */
export function writeBlinkConfig(projectDir: string, patch: Partial<BlinkConfig>): BlinkConfig {
  const brainPath = path.join(memoryDir(projectDir), MEMORY_FILES.brain);
  const existing = readBrainJsonObject(projectDir);
  if (!existing) {
    throw new Error(`No ${PRODUCT.projectDir}/${MEMORY_FILES.brain} in ${projectDir}. Run \`${PRODUCT.command} init\` first.`);
  }
  const current = readBlinkConfig(projectDir);
  const next = blinkConfigSchema.parse({
    ...current,
    ...(patch.editTracking !== undefined ? { editTracking: patch.editTracking } : {})
  });
  const merged = { ...existing, blink: next };
  writeAtomic(brainPath, `${JSON.stringify(merged, null, 2)}\n`);
  return {
    ...(next.editTracking !== undefined ? { editTracking: next.editTracking } : {})
  };
}

/** The first comment in every script Luci generates (older versions add words after it). */
const GENERATED_LINE = '// Generated by Luci';

/** Source of the cross-platform Node shim written to .luci/hooks/on-spec-gate.mjs. */
export function renderGateShim(): string {
  return `#!/usr/bin/env node
// Generated by Luci. Runs \`luci spec gate\` across macOS, Linux, and Windows.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const agentIdx = args.indexOf('--agent');
const agent = agentIdx >= 0 ? args[agentIdx + 1] : 'claude';
const shimDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(shimDir, '..', '..');

function finishOpen() {
  if (agent === 'cursor') process.stdout.write('{}\\n');
  process.exit(0);
}

// Exit quietly on clones where .luci/local/ or Luci setup is absent.
if (!existsSync(join(projectRoot, '${PRODUCT.projectDir}', '${MEMORY_FILES.brain}')) || !existsSync(join(projectRoot, '${PRODUCT.projectDir}', '${MEMORY_FILES.local}'))) {
  finishOpen();
}

const localBins = [
  join(projectRoot, 'node_modules', '@luci-dev', 'cli', 'dist', 'bin.js'),
  join(projectRoot, 'packages', 'cli', 'dist', 'bin.js')
];

const gateArgs = ['spec', 'gate', ...args];
const opts = { cwd: projectRoot, stdio: 'inherit', windowsHide: true };

// Only Luci itself: another project can have its own packages/cli/dist/bin.js.
function isLuciCli(bin) {
  try {
    return JSON.parse(readFileSync(join(bin, '..', '..', 'package.json'), 'utf8')).name === '@luci-dev/cli';
  } catch {
    return false;
  }
}

for (const bin of localBins) {
  if (existsSync(bin) && isLuciCli(bin)) {
    const res = spawnSync(process.execPath, [bin, ...gateArgs], opts);
    process.exit(res.status ?? 0);
  }
}

const isWin = process.platform === 'win32';
function quoteWinArg(a) {
  if (/[\\r\\n\\0]/.test(a)) throw new Error('Invalid gate argument');
  if (/^[A-Za-z0-9_@.,:/\\\\=-]+$/.test(a)) return a;
  return '"' + a.replace(/"/g, '\\\\"').replace(/%/g, '%%') + '"';
}
function commandOnPath(cmd) {
  const dirs = (process.env.PATH || '').split(isWin ? ';' : ':').filter(Boolean);
  for (const dir of dirs) {
    if (existsSync(join(dir, cmd))) return true;
  }
  return false;
}
function runCmd(cmd, cmdArgs) {
  if (!commandOnPath(cmd)) return null;
  if (!isWin) return spawnSync(cmd, cmdArgs, opts);
  const commandLine = [cmd, ...cmdArgs].map(quoteWinArg).join(' ');
  return spawnSync(commandLine, { ...opts, shell: true });
}

const luciCmd = isWin ? 'luci.cmd' : 'luci';
const res = runCmd(luciCmd, gateArgs);
if (res && !res.error && res.status !== null) {
  process.exit(res.status);
}

const npxCmd = isWin ? 'npx.cmd' : 'npx';
const npxRes = runCmd(npxCmd, ['--no-install', '@luci-dev/cli', ...gateArgs]);
if (npxRes && !npxRes.error && npxRes.status !== null) {
  process.exit(npxRes.status);
}

// Fail open if Luci CLI is not installed in this environment so hooks never hang an editor.
finishOpen();
`;
}

/** The project's gate script and who wrote it, or null when there is none. */
function readGateShim(projectDir: string): { text: string; byLuci: boolean } | null {
  const full = path.join(memoryDir(projectDir), MEMORY_FILES.hooks, GATE_SHIM_FILE);
  if (!fs.existsSync(full)) return null;
  // Git on Windows may check the script out with CRLF line endings: that is not a difference
  const text = stripBom(fs.readFileSync(full, 'utf8')).replace(/\r\n/g, '\n');
  const firstLines = text.split('\n', 2);
  const line = firstLines[0]?.startsWith('#!') ? firstLines[1] : firstLines[0];
  return { text, byLuci: line?.startsWith(GENERATED_LINE) ?? false };
}

/**
 * Rewrite an existing gate script that Luci generated and that differs from the current one. A script without
 * Luci's line is the person's own and stays as it is. Returns true when the script was rewritten.
 */
export function refreshGateShim(projectDir: string): boolean {
  const existing = readGateShim(projectDir);
  if (!existing?.byLuci || existing.text === renderGateShim()) return false;
  writeGateShim(projectDir);
  return true;
}

/**
 * Write .luci/hooks/on-spec-gate.mjs (committed in git, ignored by CSS scanners), unless the project has a
 * hand-written one. Returns its project-relative path.
 */
export function writeGateShim(projectDir: string): string {
  const hooksDir = path.join(memoryDir(projectDir), MEMORY_FILES.hooks);
  fs.mkdirSync(hooksDir, { recursive: true });
  if (fs.existsSync(memoryDir(projectDir))) ensureLuciIgnore(projectDir);
  const full = path.join(hooksDir, GATE_SHIM_FILE);
  if (readGateShim(projectDir)?.byLuci !== false) writeAtomic(full, renderGateShim());
  return GATE_SHIM_REL;
}

/** Source of the cross-platform Node shim written to .luci/hooks/blink-hook.mjs. */
export function renderBlinkShim(): string {
  return `#!/usr/bin/env node
// Generated by Luci. Records agent-edited files for Blink 0.9 without spawning a CLI.
import { appendFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);

function lowerWinDrive(p) {
  return /^[A-Za-z]:/.test(p) ? p[0].toLowerCase() + p.slice(1) : p;
}

function realPathOrNearest(p, pMod) {
  if (!p) return p;
  try {
    let cur = p;
    const tail = [];
    while (!existsSync(cur)) {
      const parent = pMod.dirname(cur);
      if (parent === cur) return p;
      tail.unshift(pMod.basename(cur));
      cur = parent;
    }
    const realBase = realpathSync(cur);
    return tail.length ? pMod.join(realBase, ...tail) : realBase;
  } catch {
    return p;
  }
}

function toProjectRelative(rootDir, rawPath, cwdPath) {
  const winMode = /^[A-Za-z]:[\\\\/]/.test(rootDir) || /^[A-Za-z]:[\\\\/]/.test(rawPath);
  const pMod = winMode ? win32 : posix;
  const normRoot = lowerWinDrive(pMod.resolve(rootDir));
  const baseDir = typeof cwdPath === 'string' && cwdPath ? lowerWinDrive(pMod.resolve(cwdPath)) : normRoot;
  const absTarget = pMod.isAbsolute(rawPath)
    ? lowerWinDrive(pMod.resolve(rawPath))
    : lowerWinDrive(pMod.resolve(baseDir, rawPath));
  const relativeIfInside = (root, target) => {
    const rel = pMod.relative(root, target);
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + pMod.sep) || pMod.isAbsolute(rel)) {
      return null;
    }
    return rel.split(pMod.sep).join('/');
  };
  const direct = relativeIfInside(normRoot, absTarget);
  if (direct !== null) return direct;
  const realRoot = lowerWinDrive(realPathOrNearest(normRoot, pMod));
  const realTarget = lowerWinDrive(realPathOrNearest(absTarget, pMod));
  return relativeIfInside(realRoot, realTarget);
}

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/^\\uFEFF/, '').trim();
}

async function main() {
  const args = process.argv.slice(2);
  const agentIdx = args.indexOf('--agent');
  const agent = agentIdx >= 0 && args[agentIdx + 1] ? args[agentIdx + 1] : 'claude';
  const phaseIdx = args.indexOf('--phase');
  const phase = phaseIdx >= 0 ? args[phaseIdx + 1] : 'post';
  if (phase !== 'pre' && phase !== 'post' && phase !== 'stop') {
    process.exit(0);
  }

  const shimDir = dirname(fileURLToPath(import.meta.url));
  const projectRoot = resolve(shimDir, '..', '..');
  const localDir = join(projectRoot, '${PRODUCT.projectDir}', '${MEMORY_FILES.local}');
  if (!existsSync(localDir)) {
    process.exit(0);
  }

  const raw = await readStdinText();
  if (!raw) {
    process.exit(0);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  if (!payload || typeof payload !== 'object') {
    process.exit(0);
  }

  const append = record => appendFileSync(join(localDir, 'edited-files.jsonl'), JSON.stringify(record) + '\\n', 'utf8');
  const session = typeof payload.session_id === 'string' && payload.session_id ? { session: payload.session_id } : {};

  // The end of the agent's turn: no file, only that this session stopped
  if (phase === 'stop') {
    if (payload.hook_event_name === 'Stop') {
      append({ phase, serverAt: Date.now(), agent, ...session, stopHookActive: payload.stop_hook_active === true });
    }
    return;
  }

  // Shell commands: evidence only (time, session, tool name); never read or store command text or description
  if (phase === 'pre' && COMMAND_TOOLS.has(payload.tool_name)) {
    append({
      phase,
      serverAt: Date.now(),
      agent,
      tool: payload.tool_name,
      ...session
    });
    return;
  }

  if (!FILE_TOOLS.has(payload.tool_name)) {
    process.exit(0);
  }

  const input = payload.tool_input;
  if (!input || typeof input !== 'object') {
    process.exit(0);
  }

  const rawPath = typeof input.file_path === 'string' && input.file_path
    ? input.file_path
    : (typeof input.notebook_path === 'string' && input.notebook_path ? input.notebook_path : '');
  if (!rawPath) {
    process.exit(0);
  }

  const relFile = toProjectRelative(projectRoot, rawPath, payload.cwd);
  if (!relFile) {
    process.exit(0);
  }

  const toolUseId = typeof payload.tool_use_id === 'string' && payload.tool_use_id ? { toolUseId: payload.tool_use_id } : {};
  const serverAt = Date.now();
  // When the file was written: a fast hot reload comes after it and before this record
  let written = {};
  if (phase === 'post') {
    try {
      const writtenAt = Math.floor(statSync(resolve(projectRoot, relFile)).mtimeMs);
      if (writtenAt <= serverAt) written = { writtenAt };
    } catch {
      // Deleted or unreadable: this record's own time counts
    }
  }
  append({
    phase,
    file: relFile,
    serverAt,
    ...written,
    agent,
    tool: payload.tool_name,
    ...toolUseId,
    ...session
  });
}

main().catch(() => {
  process.exit(0);
});
`;
}

/** Resolve a hook payload file path to a `/` project-relative path (or null if outside `projectDir`), case-insensitive on Windows drive letters. */
export function resolveBlinkHookFile(projectDir: string, rawPath: string, cwdPath?: string): string | null {
  const lowerDrive = (p: string) => (/^[A-Za-z]:/.test(p) ? p[0]!.toLowerCase() + p.slice(1) : p);
  const winMode = /^[A-Za-z]:[\\/]/.test(projectDir) || /^[A-Za-z]:[\\/]/.test(rawPath);
  const pMod = winMode ? path.win32 : path.posix;
  const normRoot = lowerDrive(pMod.resolve(projectDir));
  const baseDir = cwdPath ? lowerDrive(pMod.resolve(cwdPath)) : normRoot;
  const absTarget = pMod.isAbsolute(rawPath)
    ? lowerDrive(pMod.resolve(rawPath))
    : lowerDrive(pMod.resolve(baseDir, rawPath));
  const rel = pMod.relative(normRoot, absTarget);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${pMod.sep}`) || pMod.isAbsolute(rel)) {
    return null;
  }
  return rel.split(pMod.sep).join('/');
}

/** Write .luci/hooks/blink-hook.mjs (committed in git, ignored by CSS scanners). Returns its project-relative path. */
export function writeBlinkShim(projectDir: string): string {
  const hooksDir = path.join(memoryDir(projectDir), MEMORY_FILES.hooks);
  fs.mkdirSync(hooksDir, { recursive: true });
  if (fs.existsSync(memoryDir(projectDir))) ensureLuciIgnore(projectDir);
  const full = path.join(hooksDir, BLINK_SHIM_FILE);
  writeAtomic(full, renderBlinkShim());
  return BLINK_SHIM_REL;
}

export const GATE_HOOK_FILES: Readonly<Record<GateAgent, string>> = {
  claude: '.claude/settings.json',
  cursor: '.cursor/hooks.json',
  codex: '.codex/hooks.json'
};

export const HOOKS_DOCS_URL = 'https://github.com/waidesign/luci-by-pawprint.design/blob/main/docs/COMMANDS.md#edit-tracking-and-agent-hooks';

export function hookParseErrorMessage(file: string): string {
  return `Couldn't read ${file}, so Luci didn't change it. Fix the file, or add Luci's hook by hand: ${HOOKS_DOCS_URL}.`;
}

export function hookManualRemoveMessage(file: string, raw?: string): string {
  const hasGate = raw ? hasManualGateHook(raw, { kinds: ['gate'] }) : true;
  const hasBlink = raw ? hasManualGateHook(raw, { kinds: ['blink'] }) : false;
  const which = hasGate && hasBlink
    ? `${GATE_SHIM_FILE} and ${BLINK_SHIM_FILE}`
    : hasBlink
      ? BLINK_SHIM_FILE
      : GATE_SHIM_FILE;
  return `Luci can't edit ${file}. Remove Luci's hook from it by hand: the entry that runs ${which}.`;
}

export function legacyManualHookDetail(file: string): string {
  return `old hook location in ${file}, which Luci can't edit. Change the path to ${GATE_SHIM_REL} by hand.`;
}

export function legacyManualHookWarning(file: string): string {
  return `[warn] Agent hooks: ${legacyManualHookDetail(file)}`;
}

/** Project-relative hook config files for the given agents (deduplicated, in agent order). */
export function targetGateHookFiles(agents: readonly (AgentId | GateAgent)[]): string[] {
  const targets = [...new Set(agents.map(toGateAgent).filter((a): a is GateAgent => a !== null))];
  return targets.map(a => GATE_HOOK_FILES[a]);
}

export interface HookInstallResult {
  agent: GateAgent;
  file: string;
  action: 'created' | 'updated' | 'unchanged' | 'removed' | 'error';
  manual?: boolean;
  note?: string;
  error?: string;
}

export interface LegacyGateHookLocation {
  agent: GateAgent;
  file: string;
  writable: boolean;
}

export interface HookInspection {
  installed: GateAgent[];
  manual: GateAgent[];
  unparseable: { agent: GateAgent; file: string; error: string }[];
  legacy: LegacyGateHookLocation[];
}

export interface PartitionedHookTargets {
  writable: string[];
  unparseable: { agent: GateAgent; file: string; error: string }[];
}

export function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') i++;
      if (i < raw.length) out += raw[i];
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** The `"command"` string values in a settings file Luci can't parse. */
function manualHookCommands(raw: string): string[] {
  const commandPattern = /"command"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  return [...stripJsonComments(raw).matchAll(commandPattern)].map(match => match[1] ?? '');
}

/** True when any Luci hook of these kinds is in the file, even an incomplete set (used by the remove messages). */
export function hasManualGateHook(raw: string, options?: { kinds?: readonly HookKind[] }): boolean {
  const kinds = options?.kinds ?? HOOK_KINDS;
  return manualHookCommands(raw).some(value =>
    (kinds.includes('gate') && value.includes(GATE_SHIM_FILE))
    || (kinds.includes('blink') && value.includes(BLINK_SHIM_FILE))
  );
}

/** True when the hand-added hooks work: any gate command, or all three edit-tracking commands. */
function hasWorkingManualHook(raw: string, kinds: readonly HookKind[]): boolean {
  if (kinds.includes('gate') && hasManualGateHook(raw, { kinds: ['gate'] })) return true;
  if (!kinds.includes('blink')) return false;
  const phases = new Set(manualHookCommands(raw).filter(isLuciBlinkCommand).map(blinkHookPhase));
  return BLINK_HOOK_PHASES.every(phase => phases.has(phase));
}

export function hasLegacyManualGateHook(raw: string): boolean {
  const stripped = stripJsonComments(raw);
  const commandPattern = /"command"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  for (const match of stripped.matchAll(commandPattern)) {
    const value = match[1] ?? '';
    if (isLegacyLuciGateCommand(value)) return true;
  }
  return false;
}

function agentsForKinds(agents: readonly (AgentId | GateAgent)[], kinds: readonly HookKind[]): GateAgent[] {
  const uniq = [...new Set(agents.map(toGateAgent).filter((a): a is GateAgent => a !== null))];
  return uniq.filter(a => (kinds.includes('gate') && isGateAgent(a)) || (kinds.includes('blink') && isBlinkAgent(a)));
}

/** Split target hook config files into ones Luci can write/merge and ones that cannot be parsed. */
export function partitionTargetHookFiles(
  projectDir: string,
  agents: readonly (AgentId | GateAgent)[],
  options?: { kinds?: readonly HookKind[] }
): PartitionedHookTargets {
  const kinds = options?.kinds ?? (['gate'] as const);
  const targets = agentsForKinds(agents, kinds);
  const writable: string[] = [];
  const unparseable: { agent: GateAgent; file: string; error: string }[] = [];
  for (const agent of targets) {
    const rel = GATE_HOOK_FILES[agent];
    const full = path.join(projectDir, rel);
    const read = readJsonObject(full);
    if (read.exists && !read.ok) {
      if (!hasWorkingManualHook(read.raw, kinds)) {
        unparseable.push({ agent, file: rel, error: hookParseErrorMessage(rel) });
      }
    } else {
      writable.push(rel);
    }
  }
  return { writable, unparseable };
}

export type JsonObjectRead =
  | { exists: false }
  | { exists: true; ok: true; data: Record<string, unknown> }
  | { exists: true; ok: false; raw: string };

export function readJsonObject(file: string): JsonObjectRead {
  if (!fs.existsSync(file)) return { exists: false };
  const raw = stripBom(fs.readFileSync(file, 'utf8'));
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return { exists: true, ok: false, raw };
    return { exists: true, ok: true, data: parsed };
  } catch {
    return { exists: true, ok: false, raw };
  }
}

/** Put Luci's edit-tracking entry in one event's list, moving other hooks out of any entry it shared. */
function upsertBlinkEntry(list: readonly unknown[], desired: Record<string, unknown>): unknown[] {
  const next: unknown[] = [];
  let placed = false;
  for (const item of list) {
    if (!isRecord(item) || !Array.isArray(item['hooks'])) {
      next.push(item);
      continue;
    }
    const otherHooks = (item['hooks'] as unknown[]).filter(h => !(isRecord(h) && isLuciBlinkCommand(h['command'])));
    if (otherHooks.length === item['hooks'].length) {
      next.push(item);
    } else if (otherHooks.length > 0) {
      next.push({ ...item, hooks: otherHooks });
    } else if (!placed) {
      next.push(desired);
      placed = true;
    }
  }
  if (!placed) next.push(desired);
  return next;
}

function upsertClaudeOrCodexHook(
  file: string,
  rel: string,
  agent: 'claude' | 'codex',
  kinds: readonly HookKind[] = ['gate']
): { action: 'created' | 'updated' | 'unchanged' | 'error'; manual?: boolean; error?: string } {
  const read = readJsonObject(file);
  if (read.exists && !read.ok) {
    return hasWorkingManualHook(read.raw, kinds)
      ? { action: 'unchanged', manual: true }
      : { action: 'error', error: hookParseErrorMessage(rel) };
  }
  const exists = read.exists;
  const data = read.exists ? read.data : {};
  const hooks = isRecord(data['hooks']) ? { ...data['hooks'] } : {};
  const prevJson = exists ? JSON.stringify(data) : '';

  if (kinds.includes('gate')) {
    const existingStop = Array.isArray(hooks['Stop']) ? [...hooks['Stop']] : [];
    const desiredHook = {
      type: 'command',
      command: gateHookCommand(agent),
      timeout: 15
    };
    const desiredEntry = { hooks: [desiredHook] };

    let foundIdx = -1;
    for (let i = 0; i < existingStop.length; i++) {
      const item = existingStop[i];
      if (isRecord(item) && Array.isArray(item['hooks'])) {
        if (item['hooks'].some(h => isRecord(h) && isLuciGateCommand(h['command'], { kinds: ['gate'] }))) {
          foundIdx = i;
          break;
        }
      }
    }

    if (foundIdx >= 0) {
      const existingItem = existingStop[foundIdx] as Record<string, unknown>;
      const otherHooks = (existingItem['hooks'] as unknown[]).filter(
        h => !(isRecord(h) && isLuciGateCommand(h['command'], { kinds: ['gate'] }))
      );
      existingStop[foundIdx] = otherHooks.length > 0
        ? { ...existingItem, hooks: [...otherHooks, desiredHook] }
        : desiredEntry;
    } else {
      existingStop.push(desiredEntry);
    }
    hooks['Stop'] = existingStop;
  }

  if (kinds.includes('blink') && agent === 'claude') {
    // Each in its own entry: the Stop one never shares the On spec gate's entry
    for (const phase of BLINK_HOOK_PHASES) {
      const event = BLINK_HOOK_EVENTS[phase];
      const hook = {
        type: 'command',
        command: blinkHookCommand('claude', phase),
        timeout: phase === 'pre' ? BLINK_PRE_HOOK_TIMEOUT_S : 15
      };
      const matcher = phase === 'pre' ? BLINK_PRE_TOOL_MATCHER : phase === 'post' ? BLINK_POST_TOOL_MATCHER : null;
      hooks[event] = upsertBlinkEntry(
        Array.isArray(hooks[event]) ? hooks[event] : [],
        matcher ? { matcher, hooks: [hook] } : { hooks: [hook] }
      );
    }
  }

  const next = { ...data, hooks };
  if (exists && JSON.stringify(next) === prevJson) return { action: 'unchanged' };

  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return { action: exists ? 'updated' : 'created' };
}

function upsertCursorHook(
  file: string,
  rel: string,
  kinds: readonly HookKind[] = ['gate']
): { action: 'created' | 'updated' | 'unchanged' | 'error'; manual?: boolean; error?: string } {
  const read = readJsonObject(file);
  if (read.exists && !read.ok) {
    return hasManualGateHook(read.raw, { kinds })
      ? { action: 'unchanged', manual: true }
      : { action: 'error', error: hookParseErrorMessage(rel) };
  }
  const exists = read.exists;
  const data = read.exists ? read.data : {};
  const hooks = isRecord(data['hooks']) ? { ...data['hooks'] } : {};
  const existingStop = Array.isArray(hooks['stop']) ? [...hooks['stop']] : [];

  const desiredEntry = {
    command: gateHookCommand('cursor'),
    loop_limit: MAX_AUTO_FIX_ROUNDS
  };

  const foundIdx = existingStop.findIndex(item => isRecord(item) && isLuciGateCommand(item['command'], { kinds: ['gate'] }));
  const prevJson = exists ? JSON.stringify(data) : '';
  if (foundIdx >= 0) {
    existingStop[foundIdx] = desiredEntry;
  } else {
    existingStop.push(desiredEntry);
  }
  hooks['stop'] = existingStop;
  const next = { version: 1, ...data, hooks };
  if (exists && JSON.stringify(next) === prevJson) return { action: 'unchanged' };

  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return { action: exists ? 'updated' : 'created' };
}

/** Install Luci hooks (`gate` and/or `blink`) for the requested agents without clobbering existing hooks. */
export function installAgentHooks(
  projectDir: string,
  agents: readonly (AgentId | GateAgent)[],
  options?: { kinds?: readonly HookKind[] }
): { shim: string | null; shims: string[]; results: HookInstallResult[] } {
  const kinds: readonly HookKind[] = options?.kinds && options.kinds.length > 0 ? [...new Set(options.kinds)] : ['gate'];
  const targets = agentsForKinds(agents, kinds);
  if (targets.length === 0) return { shim: null, shims: [], results: [] };

  const shims: string[] = [];
  if (kinds.includes('gate')) shims.push(writeGateShim(projectDir));
  if (kinds.includes('blink')) shims.push(writeBlinkShim(projectDir));
  const shim = shims[0] ?? null;

  const results: HookInstallResult[] = [];
  for (const agent of targets) {
    const agentKinds = kinds.filter(k => k === 'gate' || isBlinkAgent(agent));
    if (agentKinds.length === 0) continue;
    const rel = GATE_HOOK_FILES[agent];
    const full = path.join(projectDir, rel);
    const outcome = agent === 'cursor'
      ? upsertCursorHook(full, rel, agentKinds)
      : upsertClaudeOrCodexHook(full, rel, agent, agentKinds);
    const note = outcome.action === 'error' || !agentKinds.includes('gate')
      ? undefined
      : agent === 'codex'
        ? 'Best effort: Codex asks you to approve new hooks with /hooks.'
        : agent === 'cursor'
          ? 'Best effort: runs in local Cursor desktop IDE (not Cloud Agents).'
          : undefined;
    results.push({
      agent,
      file: rel,
      action: outcome.action,
      ...(outcome.manual ? { manual: true } : {}),
      ...(note ? { note } : {}),
      ...(outcome.error ? { error: outcome.error } : {})
    });
  }
  if (kinds.includes('gate') && inspectAgentHooks(projectDir, { kinds: ['gate'] }).legacy.length === 0) {
    const legacyShimPath = path.join(memoryDir(projectDir), MEMORY_FILES.local, GATE_SHIM_FILE);
    if (fs.existsSync(legacyShimPath)) {
      fs.rmSync(legacyShimPath, { force: true });
    }
  }
  return { shim, shims, results };
}

function stripHooksArray(list: unknown[], kinds: readonly HookKind[]): { changed: boolean; next: unknown[] } {
  let changed = false;
  const filtered: unknown[] = [];
  for (const item of list) {
    if (!isRecord(item) || !Array.isArray(item['hooks'])) {
      filtered.push(item);
      continue;
    }
    const inner = item['hooks'].filter(h => !(isRecord(h) && isLuciGateCommand(h['command'], { kinds })));
    if (inner.length === item['hooks'].length) {
      filtered.push(item);
    } else {
      changed = true;
      if (inner.length > 0) filtered.push({ ...item, hooks: inner });
    }
  }
  return { changed, next: filtered };
}

/** Remove only Luci's hook entries, leaving any other user hooks intact. */
export function removeAgentHooks(
  projectDir: string,
  agents: readonly GateAgent[] = GATE_AGENTS,
  options?: { kinds?: readonly HookKind[] }
): HookInstallResult[] {
  const kinds = options?.kinds && options.kinds.length > 0 ? options.kinds : HOOK_KINDS;
  const results: HookInstallResult[] = [];
  for (const agent of agents) {
    const rel = GATE_HOOK_FILES[agent];
    const full = path.join(projectDir, rel);
    const read = readJsonObject(full);
    if (!read.exists) continue;
    if (!read.ok) {
      results.push({
        agent,
        file: rel,
        action: 'error',
        error: hasManualGateHook(read.raw, { kinds })
          ? hookManualRemoveMessage(rel, read.raw)
          : hookParseErrorMessage(rel)
      });
      continue;
    }
    const { data } = read;
    if (!isRecord(data['hooks'])) continue;
    const hooks = { ...data['hooks'] };
    let changed = false;

    if (agent === 'cursor') {
      if (kinds.includes('gate')) {
        const list = Array.isArray(hooks['stop']) ? hooks['stop'] : [];
        const filtered = list.filter(item => !(isRecord(item) && isLuciGateCommand(item['command'], { kinds: ['gate'] })));
        if (filtered.length !== list.length) {
          changed = true;
          if (filtered.length > 0) hooks['stop'] = filtered;
          else delete hooks['stop'];
        }
      }
    } else {
      if (kinds.includes('gate')) {
        const list = Array.isArray(hooks['Stop']) ? hooks['Stop'] : [];
        const res = stripHooksArray(list, ['gate']);
        if (res.changed) {
          changed = true;
          if (res.next.length > 0) hooks['Stop'] = res.next;
          else delete hooks['Stop'];
        }
      }
      if (kinds.includes('blink')) {
        for (const event of Object.values(BLINK_HOOK_EVENTS)) {
          const list = Array.isArray(hooks[event]) ? hooks[event] : [];
          const res = stripHooksArray(list, ['blink']);
          if (res.changed) {
            changed = true;
            if (res.next.length > 0) hooks[event] = res.next;
            else delete hooks[event];
          }
        }
      }
    }

    if (!changed) continue;

    const next: Record<string, unknown> = { ...data };
    if (Object.keys(hooks).length > 0) next['hooks'] = hooks;
    else delete next['hooks'];
    writeAtomic(full, `${JSON.stringify(next, null, 2)}\n`);
    results.push({ agent, file: rel, action: 'removed' });
  }
  return results;
}

/** Inspect installed Luci hooks (gate and/or blink), legacy .luci/local/ hooks, and unparseable files. */
export function inspectAgentHooks(
  projectDir: string,
  options?: { kinds?: readonly HookKind[] }
): HookInspection {
  const kinds = options?.kinds && options.kinds.length > 0 ? options.kinds : HOOK_KINDS;
  const installed: GateAgent[] = [];
  const manual: GateAgent[] = [];
  const unparseable: { agent: GateAgent; file: string; error: string }[] = [];
  const legacy: LegacyGateHookLocation[] = [];
  for (const agent of agentsForKinds(GATE_AGENTS, kinds)) {
    const rel = GATE_HOOK_FILES[agent];
    const full = path.join(projectDir, rel);
    const read = readJsonObject(full);
    if (!read.exists) continue;
    if (!read.ok) {
      if (hasWorkingManualHook(read.raw, kinds)) {
        installed.push(agent);
        manual.push(agent);
        if (kinds.includes('gate') && hasLegacyManualGateHook(read.raw)) {
          legacy.push({ agent, file: rel, writable: false });
        }
      } else if (!hasManualGateHook(read.raw)) {
        unparseable.push({ agent, file: rel, error: hookParseErrorMessage(rel) });
      }
      continue;
    }
    const { data } = read;
    if (!isRecord(data['hooks'])) continue;
    if (agent === 'cursor') {
      if (kinds.includes('gate')) {
        const list = Array.isArray(data['hooks']['stop']) ? data['hooks']['stop'] : [];
        if (list.some(item => isRecord(item) && isLuciGateCommand(item['command'], { kinds: ['gate'] }))) {
          installed.push(agent);
        }
        if (list.some(item => isRecord(item) && isLegacyLuciGateCommand(item['command']))) {
          legacy.push({ agent, file: rel, writable: true });
        }
      }
    } else {
      const hooksObj = data['hooks'] as Record<string, unknown>;
      const hasCommandIn = (eventName: string, pred: (cmd: unknown) => boolean) => {
        const list = Array.isArray(hooksObj[eventName]) ? (hooksObj[eventName] as unknown[]) : [];
        return list.some(
          item => isRecord(item) && Array.isArray(item['hooks']) && item['hooks'].some(h => isRecord(h) && pred(h['command']))
        );
      };
      const hasGate = kinds.includes('gate') && hasCommandIn('Stop', cmd => isLuciGateCommand(cmd, { kinds: ['gate'] }));
      // A missing edit-tracking hook counts as not installed; installing adds what is missing
      const hasBlink = kinds.includes('blink') && BLINK_HOOK_PHASES.every(phase =>
        hasCommandIn(BLINK_HOOK_EVENTS[phase], cmd => isLuciBlinkCommand(cmd) && blinkHookPhase(String(cmd)) === phase)
      );
      if (hasGate || hasBlink) installed.push(agent);
      if (kinds.includes('gate') && hasCommandIn('Stop', isLegacyLuciGateCommand)) {
        legacy.push({ agent, file: rel, writable: true });
      }
    }
  }
  return { installed, manual, unparseable, legacy };
}

export interface HookMigrationResult {
  shim: string | null;
  movedFiles: string[];
  unparseable: { agent: GateAgent; file: string; error: string }[];
  removedLegacyShim: boolean;
  results: HookInstallResult[];
}

/**
 * Move writable hooks from `.luci/local/on-spec-gate.mjs` to `.luci/hooks/on-spec-gate.mjs`.
 * Writes the new shim and updates writable settings files first; never overwrites malformed files;
 * removes `.luci/local/on-spec-gate.mjs` only after all new hooks are written and no legacy hooks remain.
 */
export function migrateAgentHooks(projectDir: string): HookMigrationResult {
  const inspection = inspectAgentHooks(projectDir, { kinds: ['gate'] });
  const writableLegacy = inspection.legacy.filter(l => l.writable);
  const unparseableLegacy = inspection.legacy
    .filter(l => !l.writable)
    .map(l => ({ agent: l.agent, file: l.file, error: legacyManualHookWarning(l.file) }));

  if (writableLegacy.length === 0) {
    return {
      shim: null,
      movedFiles: [],
      unparseable: unparseableLegacy,
      removedLegacyShim: false,
      results: []
    };
  }

  const shim = writeGateShim(projectDir);
  const results: HookInstallResult[] = [];
  const movedFiles: string[] = [];
  for (const entry of writableLegacy) {
    const full = path.join(projectDir, entry.file);
    const outcome = entry.agent === 'cursor'
      ? upsertCursorHook(full, entry.file)
      : upsertClaudeOrCodexHook(full, entry.file, entry.agent);
    results.push({
      agent: entry.agent,
      file: entry.file,
      action: outcome.action,
      ...(outcome.error ? { error: outcome.error } : {})
    });
    if (outcome.action === 'updated' || outcome.action === 'created') {
      movedFiles.push(entry.file);
    }
  }

  let removedLegacyShim = false;
  const remaining = inspectAgentHooks(projectDir, { kinds: ['gate'] }).legacy;
  if (remaining.length === 0) {
    const legacyShimPath = path.join(memoryDir(projectDir), MEMORY_FILES.local, GATE_SHIM_FILE);
    if (fs.existsSync(legacyShimPath)) {
      fs.rmSync(legacyShimPath, { force: true });
      removedLegacyShim = true;
    }
  }

  return {
    shim,
    movedFiles,
    unparseable: unparseableLegacy,
    removedLegacyShim,
    results
  };
}

/** Check whether Git ignores `.luci/hooks/` (including from a parent repository). */
export function isHooksDirGitIgnored(projectDir: string): boolean {
  const res = spawnSync('git', ['check-ignore', '-q', `${PRODUCT.projectDir}/${MEMORY_FILES.hooks}/`], {
    cwd: projectDir,
    stdio: 'ignore',
    windowsHide: true,
    shell: false
  });
  return !res.error && res.status === 0;
}

/** List which agents currently have Luci's hooks installed (defaults to On spec gate hooks). */
export function installedAgentHooks(
  projectDir: string,
  options?: { kinds?: readonly HookKind[] }
): GateAgent[] {
  return inspectAgentHooks(projectDir, { kinds: options?.kinds ?? ['gate'] }).installed;
}

export interface RemovableHookEntry {
  agent: GateAgent;
  file: string;
  event: 'Stop' | 'stop' | 'PreToolUse' | 'PostToolUse';
  command: string;
}

/** List every Luci hook entry in writable settings files that `removeAgentHooks` can remove. */
export function listRemovableAgentHooks(
  projectDir: string,
  agents: readonly GateAgent[] = GATE_AGENTS,
  options?: { kinds?: readonly HookKind[] }
): RemovableHookEntry[] {
  const kinds = options?.kinds && options.kinds.length > 0 ? options.kinds : HOOK_KINDS;
  const entries: RemovableHookEntry[] = [];
  for (const agent of agents) {
    const rel = GATE_HOOK_FILES[agent];
    const full = path.join(projectDir, rel);
    const read = readJsonObject(full);
    if (!read.exists || !read.ok) continue;
    const { data } = read;
    if (!isRecord(data['hooks'])) continue;
    if (agent === 'cursor') {
      if (kinds.includes('gate')) {
        const list = Array.isArray(data['hooks']['stop']) ? data['hooks']['stop'] : [];
        for (const item of list) {
          if (isRecord(item) && isLuciGateCommand(item['command'], { kinds: ['gate'] })) {
            entries.push({ agent, file: rel, event: 'stop', command: String(item['command']) });
          }
        }
      }
    } else {
      if (kinds.includes('gate')) {
        const list = Array.isArray(data['hooks']['Stop']) ? data['hooks']['Stop'] : [];
        for (const item of list) {
          if (!isRecord(item) || !Array.isArray(item['hooks'])) continue;
          for (const h of item['hooks']) {
            if (isRecord(h) && isLuciGateCommand(h['command'], { kinds: ['gate'] })) {
              entries.push({ agent, file: rel, event: 'Stop', command: String(h['command']) });
            }
          }
        }
      }
      if (kinds.includes('blink')) {
        for (const event of Object.values(BLINK_HOOK_EVENTS)) {
          const list = Array.isArray(data['hooks'][event]) ? data['hooks'][event] : [];
          for (const item of list) {
            if (!isRecord(item) || !Array.isArray(item['hooks'])) continue;
            for (const h of item['hooks']) {
              if (isRecord(h) && isLuciBlinkCommand(h['command'])) {
                entries.push({ agent, file: rel, event, command: String(h['command']) });
              }
            }
          }
        }
      }
    }
  }
  return entries;
}

export interface GateEvalOptions {
  agent: GateAgent;
  stdinText?: string;
  now?: string;
  /** The project's edit records (null when they can't be read). Used only with edit tracking installed. */
  editRecords?: () => readonly BlinkEditRecord[] | null;
  clock?: () => number;
  wait?: (ms: number) => void;
  /** Only say what a stop would get: nothing is sent back, so no fix round is counted. */
  readOnly?: boolean;
}

export interface GateOutcome {
  exitCode: 0 | 2;
  stdout: string;
  stderr: string;
  blocked: boolean;
  reason: 'disabled' | 'no-state' | 'no-edit' | 'not-checked' | 'no-drift' | 'loop-guard' | 'limit-reached' | 'drift-blocked';
  driftingCount: number;
  needsHumanCount: number;
}

function parseStdinJson(stdinText: string | undefined): Record<string, unknown> {
  if (!stdinText) return {};
  const clean = stripBom(stdinText).trim();
  if (!clean) return {};
  try {
    const parsed = JSON.parse(clean);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Add the gate's decision on a Claude Code Stop to Blink's edit records, so Blink knows whether the
 * turn is over or the gate sent the agent back. Written only with edit tracking installed. Never throws:
 * the gate's own result must not depend on it.
 */
export function recordBlinkGateDecision(
  projectDir: string,
  options: { stdinText?: string; blocked: boolean; now?: () => number }
): boolean {
  const payload = parseStdinJson(options.stdinText);
  if (payload['hook_event_name'] !== 'Stop') return false;
  const session = payload['session_id'];
  try {
    if (!fs.existsSync(path.join(memoryDir(projectDir), MEMORY_FILES.local))) return false;
    if (!inspectAgentHooks(projectDir, { kinds: ['blink'] }).installed.includes('claude')) return false;
    const record = {
      phase: 'gate',
      blocked: options.blocked,
      serverAt: (options.now ?? Date.now)(),
      agent: 'claude',
      ...(typeof session === 'string' && session ? { session } : {})
    };
    fs.appendFileSync(path.join(projectDir, EDITED_FILES_REL), `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function buildDriftFeedback(fixable: readonly SpecComponent[], summaryLine: string): string {
  const lines: string[] = [
    `Luci On spec gate: ${fixable.length} changed component${fixable.length === 1 ? '' : 's'} still drift${fixable.length === 1 ? 's' : ''} from your rules.`
  ];
  for (const c of fixable) {
    lines.push(`- ${oneLine(c.name)} (${oneLine(c.selector)}) [fix round ${c.fixRounds}/${MAX_AUTO_FIX_ROUNDS}]:`);
    for (const d of c.differences.slice(0, 5)) {
      lines.push(`  - ${oneLine(formatDriftDetail(d))}`);
    }
    if (c.differences.length > 5) {
      lines.push(`  - (+${c.differences.length - 5} more differences)`);
    }
  }
  lines.push(
    'Fix these differences so every changed component matches your rules, reload/verify, then finish.',
    `When done, close with: ${summaryLine}`
  );
  return lines.join('\n');
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * When the last finished check started. A state saved without that time counts by its newest verdict. A time
 * after `now` (the clock was set back) says nothing about the last edit.
 */
function lastCheckAt(state: SpecTaskState, now: number): number {
  const times = state.lastCheckedAt ? [state.lastCheckedAt] : state.components.map(c => c.checkedAt);
  return Math.max(Number.NEGATIVE_INFINITY, ...times.map(t => Date.parse(t)).filter(t => t <= now));
}

function hasRuleFile(projectDir: string, component: SpecComponent): boolean {
  return component.ruleFile !== null
    && fs.existsSync(path.join(memoryDir(projectDir), MEMORY_FILES.design, normalizeRuleKey(component.ruleFile)));
}

/**
 * Evaluate whether an agent stop should be blocked for On spec drift.
 * Enforces the 2-round per-component limit (per request with edit tracking, else per task) and infinite-loop guards.
 * With edit tracking, only a check that started after the agent's last edit counts: the gate waits a few
 * seconds for one, and otherwise lets the agent stop and says the edit wasn't checked.
 */
export function evaluateAgentGate(projectDir: string, options: GateEvalOptions): GateOutcome {
  const { agent } = options;
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const allow = (reason: GateOutcome['reason'], driftingCount = 0, needsHumanCount = 0, note = ''): GateOutcome => ({
    exitCode: 0,
    stdout: agent === 'cursor' ? '{}\n' : note ? `${note}\n` : '',
    stderr: '',
    blocked: false,
    reason,
    driftingCount,
    needsHumanCount
  });

  const config = readOnSpecConfig(projectDir);
  if (!config.blockDone) return allow('disabled');

  const store = new SpecStore(projectDir);
  if (!store.available || !fs.existsSync(store.stateFile)) return allow('no-state');

  const save = (next: SpecTaskState) => (options.readOnly ? next : store.writeState(next));

  const stdin = parseStdinJson(options.stdinText);
  const sentBack = stdin['stop_hook_active'] === true;
  let state = store.readState();
  // Drift whose rule file is gone is nobody's to fix
  const driftNow = () => state.components.filter(c => c.state === 'drift' && hasRuleFile(projectDir, c));
  let drifting = driftNow();

  const editTracking = agent === 'claude'
    && options.editRecords !== undefined
    && stdin['hook_event_name'] === 'Stop'
    && inspectAgentHooks(projectDir, { kinds: ['blink'] }).installed.includes('claude');
  if (editTracking) {
    const needsHuman = drifting.filter(c => c.needsHuman).length;
    const session = stdin['session_id'];
    // Without a readable record there is no edit to hold the agent for, or to name as not checked
    const { lastEditAt, firstStopAt } = readGateTurn(options.editRecords?.() ?? [], {
      ...(typeof session === 'string' && session ? { session } : {}),
      sentBack,
      startedAt
    });
    if (lastEditAt === null) return allow('no-edit', drifting.length, needsHuman);

    const wait = options.wait ?? sleepSync;
    while (lastCheckAt(state, clock()) < lastEditAt) {
      const left = startedAt + GATE_CHECK_WAIT_MS - clock();
      if (left <= 0) {
        return allow('not-checked', drifting.length, needsHuman, JSON.stringify({ systemMessage: GATE_NOT_CHECKED_MESSAGE }));
      }
      wait(Math.min(GATE_CHECK_POLL_MS, left));
      state = store.readState();
    }
    // Another screen may finish first: give an open page with older drift time to look at it again
    const isFresh = (c: SpecComponent) => {
      const at = Date.parse(c.checkedAt);
      return at >= lastEditAt && at <= clock();
    };
    while (driftNow().length > 0 && !driftNow().some(isFresh)) {
      const left = Math.min(lastEditAt + GATE_RECHECK_WAIT_MS, startedAt + GATE_CHECK_WAIT_MS) - clock();
      if (left <= 0) break;
      wait(Math.min(GATE_CHECK_POLL_MS, left));
      state = store.readState();
    }
    // A check covers the page it ran on: drift it didn't look at again blocks nobody
    drifting = driftNow().filter(isFresh);
    // Every new request starts with its own fix tries
    for (const c of drifting) {
      if (c.lastBlockedAt && Date.parse(c.lastBlockedAt) >= firstStopAt) continue;
      c.fixRounds = 0;
      c.needsHuman = false;
      c.lastBlockedAt = null;
    }
  }
  if (drifting.length === 0) return allow('no-drift');

  // Cursor loop/abort guards
  if (agent === 'cursor') {
    const status = stdin['status'];
    const loopCount = stdin['loop_count'];
    if (status === 'aborted' || status === 'error') {
      return allow('loop-guard', drifting.length, drifting.filter(c => c.needsHuman).length);
    }
    if (typeof loopCount === 'number' && loopCount >= MAX_AUTO_FIX_ROUNDS) {
      let changed = false;
      for (const c of drifting) {
        // Cursor counts the follow-ups of every stop hook, not only Luci's
        if (c.fixRounds > 0 && !c.needsHuman) {
          c.needsHuman = true;
          changed = true;
        }
      }
      if (changed) save(state);
      return allow('limit-reached', drifting.length, state.components.filter(c => c.needsHuman).length);
    }
  }

  const fixable = drifting.filter(c => c.fixRounds < MAX_AUTO_FIX_ROUNDS);
  const exhausted = drifting.filter(c => c.fixRounds >= MAX_AUTO_FIX_ROUNDS);

  // If every remaining drifting component already hit the 2-round cap -> mark needsHuman and stop.
  if (fixable.length === 0) {
    let changed = false;
    for (const c of exhausted) {
      if (!c.needsHuman) {
        c.needsHuman = true;
        changed = true;
      }
    }
    const saved = changed ? save(state) : state;
    const needsHumanCount = saved.components.filter(c => c.state === 'drift' && c.needsHuman).length;
    const summary = formatAgentSummaryLine(saved);
    return allow(
      'limit-reached',
      drifting.length,
      needsHumanCount,
      `${summary}: stop trying on components that need you (Excuse, Update rule, or Send back in the devtool).`
    );
  }

  // Claude / Codex infinite-loop guard: if stop_hook_active is true AND no fresh check occurred since our
  // last block, do not loop. With edit tracking each component goes by its own check; otherwise all of them
  // go by the whole file's time (every fixable component has lastBlockedAt >= state.updatedAt).
  let toFix = fixable;
  if (sentBack) {
    toFix = editTracking
      ? fixable.filter(c => !c.lastBlockedAt || Date.parse(c.lastBlockedAt) < Date.parse(c.checkedAt))
      : fixable.every(c => Boolean(c.lastBlockedAt) && c.lastBlockedAt! >= state.updatedAt) ? [] : fixable;
    if (toFix.length === 0) {
      return allow(
        'loop-guard',
        drifting.length,
        drifting.filter(c => c.needsHuman).length,
        'Luci On spec gate: no new check ran since the last stop; allowing stop to avoid a loop.'
      );
    }
  }

  // Block and increment fixRounds (preserving state.updatedAt so stale-check guard stays accurate).
  const now = options.now ?? new Date(clock()).toISOString();
  for (const c of toFix) {
    c.fixRounds += 1;
    c.lastBlockedAt = now;
  }
  for (const c of exhausted) {
    c.needsHuman = true;
  }
  const saved = save(state);
  const needsHumanCount = saved.components.filter(c => c.state === 'drift' && c.needsHuman).length;
  const feedback = buildDriftFeedback(toFix, formatAgentSummaryLine(saved));

  if (agent === 'cursor') {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ followup_message: feedback })}\n`,
      stderr: '',
      blocked: true,
      reason: 'drift-blocked',
      driftingCount: drifting.length,
      needsHumanCount
    };
  }

  return {
    exitCode: 2,
    stdout: '',
    stderr: `${feedback}\n`,
    blocked: true,
    reason: 'drift-blocked',
    driftingCount: drifting.length,
    needsHumanCount
  };
}
