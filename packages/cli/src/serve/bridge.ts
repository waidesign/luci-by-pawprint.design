/**
 * The bridge between Luci's dev toolbar (in the browser) and the project's memory folder: a small
 * HTTP server on 127.0.0.1 that keeps feedback items in .luci/feedback/ and saves captures to
 * .luci/design/, the same files luci-mcp serves to the agent. It also serves the toolbar script.
 *
 * Safety: it listens on 127.0.0.1 only; the Host header must name it (no DNS rebinding); browsers
 * may connect and write only from an app address the person allowed (`serve.allowedOrigins`, on this machine)
 * or from Luci's own extension (other extension IDs only with --allow-extension). A GET without an Origin is
 * answered: programs send none, and neither does an extension with access to 127.0.0.1; every
 * write needs a JSON body, the X-Luci header, which a page can only send after the CORS check, and the
 * key of this run, which only `POST /connect` hands out.
 * What it reads and writes, in .luci/, in ~/.luci/ and in the project, is listed in SECURITY.md.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import {
  CheckStore,
  DesignError,
  DesignStore,
  FeedbackError,
  FeedbackStore,
  FigmaError,
  FigmaStore,
  SpecError,
  SpecStore,
  ensureLuciIgnore,
  findStylesheets,
  getUpdateStatus,
  installAgentHooks,
  installedAgentHooks,
  partitionTargetHookFiles,
  projectAgents,
  proposeCaptureRule,
  readOnSpecConfig,
  readUserProfile,
  readUserRole,
  writeOnSpecConfig,
  writeUpdatePreferences,
  writeUserRole,
  type FetchLike
} from '@luci-dev/brain';
import {
  FIGMA_DIFF_GROUPS,
  figmaLayerEntrySchema
} from '@luci-dev/format/figma';
import {
  blinkContextPostRequestSchema,
  blinkSummarySchema,
  buildBaseline,
  checkRunSchema,
  onSpecConfigSchema,
  ruleMetaSchema,
  specComponentSchema
} from '@luci-dev/format/capture';
import {
  evaluateBlinkContext,
  getBlinkContext,
  getBlinkRecords,
  writeBlinkSummary,
  type BlinkGuardOptions
} from './blinkContext.js';
import { isLoopbackOrigin, readAllowedOrigins } from './allowedOrigins.js';
import { serverResolver } from './resolve.js';

export { isLoopbackOrigin };
import { cliVersion } from '../version.js';
import { PRODUCT } from '@luci-dev/format';
import { DETAIL_LEVELS, FEEDBACK_INTENTS, FEEDBACK_PRIORITIES, REVIEWER_ROLES, pushBackNote, pushBackSchema, designCheckSchema, feedbackItemSchema, formatFeedbackPrompt, layoutSchema, wireframeSchema } from '@luci-dev/format/feedback';

export const DEFAULT_PORT = 4545;
/** The header every write must carry (a page cannot send it without passing the CORS check). */
export const BRIDGE_HEADER = 'x-luci';
/** Carries the key of this run, which `POST /connect` hands to the app's toolbar and Luci's extension. */
export const BRIDGE_KEY_HEADER = 'x-luci-key';
/** Toolbar-only header required for human Figma answer/diff/override writes. */
export const BRIDGE_FIGMA_TOKEN_HEADER = 'x-luci-figma-token';
export const MAX_BODY_BYTES = 3 * 1024 * 1024;
/** The rest of a larger body is read and thrown away, so the sender gets the answer; past either limit the connection is cut. */
export const MAX_DISCARD_BYTES = 32 * 1024 * 1024;
export const MAX_DISCARD_MS = 5_000;

export interface BridgeOptions {
  projectDir: string;
  /** 0 picks a free port. Default 4545. */
  port?: number;
  /** The toolbar script to serve at /toolbar.js, or null when it is not built. */
  toolbarScript?: () => string | null;
  /** Luci's version, for /health. */
  version?: string;
  /** More browser extensions to answer, by ID, besides Luci's own (an unpacked build has an ID of its own). */
  extensionIds?: readonly string[];
  /** Optional test overrides for /updates endpoints. */
  fetchImpl?: FetchLike;
  entryFile?: string;
  /** Optional test overrides for Blink edit-record reader / file-system guard. */
  blinkOptions?: BlinkGuardOptions;
  /** A local address nobody allowed yet asked to connect (`luci serve` asks the person about it). */
  onUnknownAddress?: (address: string) => void;
  /**
   * Tests only: answer every page on this machine, as if its address were allowed. Only a test passes
   * it; `luci serve` has no option, environment variable or setting for it. A write may leave the key
   * out then, but a wrong one is still refused.
   */
  testLocalPages?: boolean;
}

export interface Bridge {
  url: string;
  port: number;
  figmaToken: string;
  close(): Promise<void>;
}

/** Compares a secret from a header in constant time. */
function sameSecret(headerVal: string | string[] | undefined, expected: string): boolean {
  if (typeof headerVal !== 'string' || headerVal.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(headerVal, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

/** An origin's host; empty for "null" (a sandboxed page) and anything else that is no URL. */
function hostOf(origin: string): string {
  try { return new URL(origin).hostname; } catch { return ''; }
}

/**
 * Luci's own extension: its Chrome Web Store ID (Chrome and Edge install it from there). Another
 * extension, or a copy someone built and loaded unpacked (it gets an ID of its own), is answered only
 * when `luci serve --allow-extension <id>` names it.
 */
export const LUCI_EXTENSION_IDS: readonly string[] = ['hjgfoiecmdjankhmifdicejiolnfkfmn'];

/**
 * What the extension in the Chrome Web Store (0.8.2) writes without a key: it doesn't know `/connect`.
 * Remove this one month after the extension that sends the key is in the store.
 */
const KEYLESS_EXTENSION_WRITES: ReadonlySet<string> = new Set(['POST /design', 'POST /rule', 'POST /updates/check', 'PATCH /updates/settings']);

/** An extension ID as browsers write them: Chrome's 32 letters a-p, or Firefox and Safari's UUIDs. */
export const EXTENSION_ID = /^(?:[a-p]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** An origin of one of the allowed browser extensions (chrome-extension:, moz-extension: or safari-web-extension:). */
export function isExtensionOrigin(origin: string, allowedIds: readonly string[] = LUCI_EXTENSION_IDS): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'chrome-extension:' && u.protocol !== 'moz-extension:' && u.protocol !== 'safari-web-extension:') return false;
    const id = u.hostname.toLowerCase();
    return allowedIds.some(a => a.toLowerCase() === id);
  } catch {
    return false;
  }
}

/**
 * An origin the bridge answers at all: local pages, or Luci's extension (and any extension IDs allowed).
 * A local page gets more than the 403 below only when the project allows its address.
 */
export function isAllowedOrigin(origin: string, allowedIds: readonly string[] = LUCI_EXTENSION_IDS): boolean {
  return isLoopbackOrigin(origin) || isExtensionOrigin(origin, allowedIds);
}

/**
 * A source path as the project knows it: an absolute path inside the project becomes relative
 * ("/home/me/shop/src/App.tsx" -> "src/App.tsx"); anything else is kept as the browser saw it.
 */
export function relativeSource(projectDir: string, file: string): string {
  const abs = /^[A-Za-z]:[\\/]/.test(file) || file.startsWith('/') ? path.resolve(file) : null;
  if (!abs) return file;
  const rel = path.relative(projectDir, abs);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : file;
}

const newItemSchema = z.object({
  page: z.object({ url: z.string().min(1), route: z.string().min(1).optional(), title: z.string().optional(), source: z.string().min(1).optional() }),
  target: feedbackItemSchema.shape.target,
  comment: z.string().trim().min(1),
  layout: layoutSchema.optional(),
  wireframe: wireframeSchema.optional(),
  check: designCheckSchema.optional(),
  reviewerRoles: z.array(z.enum(REVIEWER_ROLES)).min(1).optional(),
  intent: z.enum(FEEDBACK_INTENTS),
  priority: z.enum(FEEDBACK_PRIORITIES)
});
/** A side effect to push back: Luci writes the comment itself, so a page can't put words in it as the person's. */
const pushBackRequestSchema = z.object({ page: newItemSchema.shape.page, target: feedbackItemSchema.shape.target, name: z.string().trim().min(1).max(400), pushBack: pushBackSchema });
const patchSchema = z.union([
  z.object({ action: z.literal('edit'), comment: z.string().trim().min(1).optional(), intent: z.enum(FEEDBACK_INTENTS).optional(), priority: z.enum(FEEDBACK_PRIORITIES).optional() }),
  z.object({ action: z.literal('done') }),
  z.object({ action: z.literal('reopen') })
]);
const promptSchema = z.object({ detail: z.enum(DETAIL_LEVELS).optional(), includeSent: z.boolean().optional(), refs: z.array(z.string()).optional() });
const clearSchema = z.object({ which: z.enum(['done', 'all']) });
const resolveSchema = z.object({
  frames: z.array(z.object({ url: z.string().min(1).max(4096), line: z.number().int().positive(), column: z.number().int().positive().optional() })).max(20)
});
const designSchema = z.object({ fileName: z.string().min(1), markdown: z.string().min(1) });
const designRestoreSchema = z.object({
  fileName: z.string().min(1),
  markdown: z.string().min(1),
  meta: ruleMetaSchema.optional(),
  figmaLayers: z.record(z.string(), figmaLayerEntrySchema).optional()
});
const ruleSchema = z.object({ file: z.string().min(1).max(200) });
const specVerdictsSchema = z.object({
  components: z.array(specComponentSchema).max(500),
  widths: z.array(z.number().int().positive()).min(1).max(4).optional(),
  replace: z.boolean().optional(),
  keep: z.array(z.string().max(10_000)).max(1000).optional(),
  /** The checked screen (a pathname): `replace` removes only its components. */
  page: z.string().min(1).max(2000).optional(),
  /** When the finished check started. A check that changed nothing sends this with no components. */
  lastCheckedAt: z.iso.datetime().optional()
});
const specExcuseBodySchema = z.object({
  componentId: z.string().min(1).max(1200),
  reason: z.string().trim().min(1).max(2000),
  role: z.enum(REVIEWER_ROLES).optional(),
  property: z.string().max(200).optional()
});
const specUpdateRuleBodySchema = z.object({
  componentId: z.string().min(1).max(1200).optional(),
  ruleFile: z.string().min(1).max(1000),
  markdown: z.string().min(1),
  role: z.enum(REVIEWER_ROLES).optional(),
  note: z.string().max(2000).optional()
});
const specReviewedBodySchema = z.object({
  ruleFile: z.string().min(1).max(1000),
  role: z.enum(REVIEWER_ROLES).optional(),
  note: z.string().max(2000).optional()
});
const specSendBackBodySchema = z.object({
  componentId: z.string().min(1).max(1200),
  note: z.string().max(2000).optional(),
  role: z.enum(REVIEWER_ROLES).optional()
});
const updateSettingsBodySchema = z.object({
  check: z.boolean().optional(),
  auto: z.boolean().optional(),
  dismissedVersion: z.string().max(40).nullable().optional()
});

const profileBodySchema = z.object({
  role: z.enum(REVIEWER_ROLES)
});
const figmaAnswerBodySchema = z.object({
  questionId: z.string().min(1).max(200),
  optionId: z.string().min(1).max(200),
  customValue: z.string().max(1000).optional(),
  selector: z.string().max(500).optional(),
  component: z.string().max(200).optional(),
  file: z.string().max(500).optional(),
  role: z.enum(REVIEWER_ROLES).optional()
});
const figmaDecideBodySchema = z.object({
  itemId: z.string().min(1).max(200).optional(),
  group: z.enum(FIGMA_DIFF_GROUPS).optional(),
  action: z.enum(['accept', 'reject', 'keep-override', 'use-figma', 'remove-override', 'rematch', 'manual', 'remove-rule', 'restore-removed', 'keep-removed']),
  rematchTargetKey: z.string().max(300).optional(),
  confirmSwap: z.boolean().optional(),
  reason: z.string().max(2000).optional(),
  role: z.enum(REVIEWER_ROLES).optional()
});
const figmaOverrideBodySchema = z.object({
  ruleFile: z.string().min(1).max(1000),
  part: z.string().trim().min(1).max(200),
  property: z.string().trim().min(1).max(200),
  localValue: z.string().trim().min(1).max(500),
  reason: z.string().trim().min(1).max(2000),
  role: z.enum(REVIEWER_ROLES).optional()
});
const figmaChangeMatchBodySchema = z.object({
  layerKey: z.string().min(1).max(300),
  component: z.string().max(200).optional(),
  file: z.string().max(500).optional(),
  selector: z.string().max(500).optional(),
  role: z.enum(REVIEWER_ROLES).optional()
});

const isJson = (req: http.IncomingMessage) => /^application\/json\b/i.test(req.headers['content-type'] ?? '');

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

function readBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let discardTimer: NodeJS.Timeout | undefined;
    const refuse = () => {
      clearTimeout(discardTimer);
      reject(new HttpError(413, 'The request is too large.'));
    };
    /** Still sending at a limit: answer, then drop the connection instead of reading on. */
    const cutOff = () => {
      req.pause();
      res.once('finish', () => req.destroy());
      refuse();
    };
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (tooLarge) {
        if (size > MAX_DISCARD_BYTES) cutOff();
        return;
      }
      if (size > MAX_BODY_BYTES) {
        // Closing now would break the connection under a sender that is still writing, before it reads the answer
        tooLarge = true;
        chunks = [];
        res.setHeader('connection', 'close');
        discardTimer = setTimeout(cutOff, MAX_DISCARD_MS);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) { refuse(); return; }
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(text ? JSON.parse(text) : {}); } catch { reject(new HttpError(400, 'The body is not valid JSON.')); }
    });
    req.on('error', err => {
      if (tooLarge) refuse();
      else reject(err);
    });
  });
}

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, z.prettifyError(r.error));
  return r.data;
};

const SKIP_MTIME_DIRS = new Set(['node_modules', '.git', '.luci', 'dist', 'build', '.next', '.nuxt', '.output', 'coverage']);

/**
 * Best-effort timestamp of the project's latest change, for Team Feedback staleness checks:
 * uses the latest git commit time in a git repo; otherwise checks a shallow slice of files
 * (capped so `/health` never scans a whole repo).
 */
function readProjectLastModified(projectDir: string): string | undefined {
  if (fs.existsSync(path.join(projectDir, '.git'))) {
    try {
      const out = execFileSync('git', ['log', '-1', '--format=%cI'], {
        cwd: projectDir,
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      if (out && !Number.isNaN(Date.parse(out))) return new Date(out).toISOString();
    } catch {
      // empty repo or git unavailable; fall through to cheap shallow scan
    }
  }
  let newest = 0;
  let seen = 0;
  const MAX_ENTRIES = 60;
  const scan = (dir: string, depth: number) => {
    if (depth > 2 || seen >= MAX_ENTRIES) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (seen >= MAX_ENTRIES) break;
      if (SKIP_MTIME_DIRS.has(entry.name)) continue;
      seen++;
      const full = path.join(dir, entry.name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs > newest) newest = st.mtimeMs;
        else if (st.isDirectory() && depth < 2 && /^(src|app|pages|components|public|styles)$/i.test(entry.name)) {
          scan(full, depth + 1);
        }
      } catch { /* ignore unreadable entries */ }
    }
  };
  scan(projectDir, 0);
  return newest > 0 ? new Date(newest).toISOString() : undefined;
}

export function startBridge(options: BridgeOptions): Promise<Bridge> {
  // Keep Tailwind v4 / content scanners from watching .luci/design/ and triggering Vite full-reloads on save
  try { ensureLuciIgnore(options.projectDir); } catch { /* read-only or uninitialized */ }
  const feedback = new FeedbackStore(options.projectDir);
  const design = new DesignStore(options.projectDir);
  const checks = new CheckStore(options.projectDir);
  const spec = new SpecStore(options.projectDir);
  const figma = new FigmaStore(options.projectDir);
  if (figma.available) {
    try { figma.refreshCodeComponentChanges(); } catch { /* ignore unreadable layers */ }
  }
  // Both live in this process only: never in a file, a log or /toolbar.js, which any web page can load
  const key = crypto.randomBytes(32).toString('hex');
  const figmaToken = crypto.randomBytes(24).toString('hex');
  const resolveServer = serverResolver(options.projectDir);
  const extensionIds = [...LUCI_EXTENSION_IDS, ...(options.extensionIds ?? [])];
  const allowed = (o: string) => isAllowedOrigin(o, extensionIds);
  let addresses = readAllowedOrigins(options.projectDir);
  /** Whether the person allowed this app's address. The list is read again for an unknown one, so no restart is needed. */
  const knownApp = (o: string) => {
    if (options.testLocalPages || addresses.includes(o)) return true;
    addresses = readAllowedOrigins(options.projectDir);
    return addresses.includes(o);
  };
  let port = options.port ?? DEFAULT_PORT;
  let cachedModified: { at: number; value?: string } | null = null;
  const lastModifiedAt = () => {
    const now = Date.now();
    if (!cachedModified || now - cachedModified.at > 10_000) {
      cachedModified = { at: now, value: readProjectLastModified(options.projectDir) };
    }
    return cachedModified.value;
  };

  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    const send = (status: number, body: unknown, type = 'application/json; charset=utf-8') => {
      const headers: Record<string, string> = { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      if (origin && allowed(origin)) {
        Object.assign(headers, {
          'access-control-allow-origin': origin,
          vary: 'Origin',
          'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': `content-type, ${BRIDGE_HEADER}, ${BRIDGE_KEY_HEADER}, ${BRIDGE_FIGMA_TOKEN_HEADER}`,
          'access-control-allow-private-network': 'true',
          'access-control-max-age': '600'
        });
      }
      res.writeHead(status, headers).end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    const handle = async () => {
      // DNS rebinding: a page on another name that resolves to 127.0.0.1 has that name in Host
      const host = (req.headers.host ?? '').toLowerCase();
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'Unknown host.');
      if (origin && !allowed(origin)) {
        const id = hostOf(origin);
        throw new HttpError(403, id && isExtensionOrigin(origin, [id])
          ? `${PRODUCT.name} only answers its own browser extension. For a build you loaded yourself, start \`${PRODUCT.command} serve --allow-extension ${id}\`.`
          : `${PRODUCT.name} only answers pages on this machine and its own browser extension.`);
      }
      if (req.method === 'OPTIONS') { send(204, ''); return; }

      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const route = url.pathname.replace(/\/+$/, '') || '/';
      const write = req.method !== 'GET';
      const script = req.method === 'GET' && route === '/toolbar.js';
      if (origin && !script && !isExtensionOrigin(origin, extensionIds) && !knownApp(origin)) {
        const address = new URL(origin).origin;
        const asksToConnect = route === '/connect' && req.method === 'POST' && req.headers[BRIDGE_HEADER] === '1' && isJson(req);
        if (asksToConnect) options.onUnknownAddress?.(address);
        // The page may read this answer, so it holds nothing but the page's own address
        throw new HttpError(403, `${PRODUCT.name} doesn't know this address yet: ${address}. If it's your app, run \`${PRODUCT.command} toolbar allow ${address}\` in your project.`);
      }
      if (write) {
        if (req.headers[BRIDGE_HEADER] !== '1') throw new HttpError(403, `Writes need the ${BRIDGE_HEADER} header.`);
        if (req.method !== 'DELETE' && !isJson(req)) throw new HttpError(415, 'Send JSON.');
        // Not for /connect, which hands the key out, and /updates/apply, which only answers with a sentence
        if (route !== '/connect' && route !== '/updates/apply' && !sameSecret(req.headers[BRIDGE_KEY_HEADER], key)) {
          const publishedExtension = origin !== undefined && isExtensionOrigin(origin, extensionIds) && KEYLESS_EXTENSION_WRITES.has(`${req.method} ${route}`);
          const mayLeaveItOut = publishedExtension || options.testLocalPages === true;
          if (!mayLeaveItOut || req.headers[BRIDGE_KEY_HEADER] !== undefined) throw new HttpError(403, `${PRODUCT.name} restarted. Reload this page.`, 'key');
        }
      }

      if (req.method === 'GET' && route === '/health') {
        const modified = lastModifiedAt();
        send(200, { ok: true, product: PRODUCT.name, version: options.version ?? '', project: options.projectDir, initialized: feedback.available, ...(modified ? { lastModifiedAt: modified } : {}) });
        return;
      }
      if (script) {
        const text = options.toolbarScript?.() ?? null;
        if (!text) throw new HttpError(404, 'The toolbar script is not built. Run `pnpm build` in the Luci repository.');
        send(
          200,
          `window.__LUCI_BRIDGE__ = ${JSON.stringify(`http://${host}`)};\n${text}`,
          'text/javascript; charset=utf-8'
        );
        return;
      }
      // The keys, for the app's toolbar and Luci's extension. A page's request always has its real Origin
      if (route === '/connect' && req.method === 'POST') {
        if (!origin && !options.testLocalPages) throw new HttpError(403, `${PRODUCT.name} only answers pages on this machine and its own browser extension.`);
        send(200, origin && isExtensionOrigin(origin, extensionIds) ? { key } : { key, figmaToken });
        return;
      }
      // Server components' positions (read only: source maps inside the project)
      if (route === '/resolve' && req.method === 'POST') {
        const body = parse(resolveSchema, await readBody(req, res));
        send(200, { locations: body.frames.map(f => resolveServer(f)) });
        return;
      }
      if (!feedback.available) throw new HttpError(409, `No ${PRODUCT.projectDir}/ in ${options.projectDir}. Run \`${PRODUCT.command} init\` there first.`);

      if (route === '/feedback' && req.method === 'GET') { send(200, { items: feedback.list() }); return; }
      if (route === '/feedback' && req.method === 'POST') {
        const body = parse(newItemSchema, await readBody(req, res));
        const rel = (file: string) => relativeSource(options.projectDir, file);
        const item = feedback.add({
          ...body,
          page: { ...body.page, ...(body.page.source ? { source: rel(body.page.source) } : {}) },
          target: { ...body.target, ...(body.target.source ? { source: { ...body.target.source, file: rel(body.target.source.file) } } : {}) }
        });
        send(201, { item });
        return;
      }
      if (route === '/feedback/prompt' && req.method === 'POST') {
        const body = parse(promptSchema, await readBody(req, res));
        const open = body.includeSent ? feedback.open() : feedback.list({ status: ['pending'] });
        const items = body.refs ? open.filter(i => body.refs!.includes(i.ref)) : open;
        if (!items.length) { send(200, { prompt: null, refs: [] }); return; }
        const prompt = formatFeedbackPrompt(items, { detail: body.detail ?? 'standard' });
        feedback.markSent(items.map(i => i.id));
        send(200, { prompt, refs: items.map(i => i.ref) });
        return;
      }
      if (route === '/feedback/clear' && req.method === 'POST') { send(200, { removed: feedback.clear(parse(clearSchema, await readBody(req, res)).which) }); return; }
      const one = /^\/feedback\/(P\d+-A\d+)$/.exec(route)?.[1];
      if (one && req.method === 'PATCH') {
        const body = parse(patchSchema, await readBody(req, res));
        const item = body.action === 'done' ? feedback.markDone(one)
          : body.action === 'reopen' ? feedback.reopen(one)
          : feedback.edit(one, { ...(body.comment ? { comment: body.comment } : {}), ...(body.intent ? { intent: body.intent } : {}), ...(body.priority ? { priority: body.priority } : {}) });
        send(200, { item });
        return;
      }
      if (one && req.method === 'DELETE') {
        if (!feedback.remove(one)) throw new HttpError(404, `No feedback item ${one}.`);
        send(200, { removed: [one] });
        return;
      }
      if (route === '/design' && req.method === 'GET') { send(200, { files: design.list() }); return; }
      // Automatic design check (v0.4): the toolbar's latest run of each check, for the agent
      if (route === '/checks' && req.method === 'GET') { send(200, { runs: checks.list() }); return; }
      if (route === '/checks' && req.method === 'POST') {
        if (!checks.available) throw new HttpError(409, `No ${PRODUCT.projectDir}/ in this project yet: run \`${PRODUCT.command} init\` there.`);
        const run = parse(checkRunSchema, await readBody(req, res));
        checks.save(run);
        const { resolved, updated } = feedback.reconcileWithCheck(run);
        if (resolved.length) {
          console.info(`Luci: Auto-check resolved ${resolved.length} feedback note${resolved.length === 1 ? '' : 's'} (${resolved.join(', ')}) for ${run.label || run.design}.`);
        }
        send(201, { saved: true, resolved, updated });
        return;
      }
      // The project's own tokens (v0.4, remap to my tokens): read from its stylesheets now, so they are current
      if (route === '/tokens' && req.method === 'GET') {
        const baseline = buildBaseline(findStylesheets(options.projectDir), { project: 'project', captured: new Date().toISOString().slice(0, 10) });
        send(200, { tokens: baseline.tokens.map(t => ({ token: t.token, value: t.resolved })), stylesheets: baseline.files.length });
        return;
      }
      // One saved file's text (a design check reads its design file); only names in .luci/design/
      const designFile = /^\/design\/([^/]+)$/.exec(route)?.[1];
      if (designFile && req.method === 'GET') {
        let file: string;
        try {
          file = decodeURIComponent(designFile);
        } catch {
          throw new HttpError(400, `Malformed URI encoding in design file path: ${designFile}`);
        }
        const markdown = design.read(file);
        if (markdown === null) throw new HttpError(404, `No design file ${file} in ${PRODUCT.projectDir}/design/.`);
        send(200, { file, markdown });
        return;
      }
      if (designFile && req.method === 'DELETE') {
        let file: string;
        try {
          file = decodeURIComponent(designFile);
        } catch {
          throw new HttpError(400, `Malformed URI encoding in design file path: ${designFile}`);
        }
        const markdown = design.read(file);
        const figmaLayers = figma.removeRuleBinding(file);
        const res = spec.removeRule(file, { keepAsNoRule: true });
        if (!res.removedFile && !res.removedMeta) {
          throw new HttpError(404, `No design file ${file} in ${PRODUCT.projectDir}/design/.`);
        }
        send(200, {
          removed: true,
          file,
          ...(markdown !== null ? {
            undo: {
              fileName: file,
              markdown,
              ...(res.previousMeta ? { meta: res.previousMeta } : {}),
              ...(Object.keys(figmaLayers).length > 0 ? { figmaLayers } : {})
            }
          } : {})
        });
        return;
      }
      if (route === '/design/restore' && req.method === 'POST') {
        const body = parse(designRestoreSchema, await readBody(req, res));
        const saved = spec.restoreRule({
          fileName: body.fileName,
          markdown: body.markdown,
          ...(body.meta ? { meta: body.meta } : {})
        });
        figma.restoreRuleBinding(body.fileName, body.figmaLayers);
        send(200, { restored: true, ...saved });
        return;
      }
      // Capture to rule (v0.3.2): a saved component capture becomes a proposed rule (never rules.md itself)
      if (route === '/rule' && req.method === 'POST') {
        const body = parse(ruleSchema, await readBody(req, res));
        const rule = proposeCaptureRule(options.projectDir, body.file);
        send(rule.existed ? 200 : 201, { path: rule.path, existed: rule.existed, rule: rule.proposal.proposed });
        return;
      }
      if (route === '/design' && req.method === 'POST') {
        const body = parse(designSchema, await readBody(req, res));
        const saved = design.save(body.fileName, body.markdown);
        if (!body.fileName.includes('.collection.')) {
          spec.recordRuleCreated(body.fileName, {
            origin: 'capture',
            role: readUserRole(),
            note: saved.replaced ? 'Replaced from Capture toolbar' : 'Saved from Capture toolbar'
          });
        }
        send(201, saved);
        return;
      }
      // On spec (v0.7): verdicts, human decisions (Excuse, Update rule, Send back, Reviewed), profile & settings
      if (route === '/spec' && req.method === 'GET') {
        const state = spec.readState();
        const rulesMeta = spec.listRulesMeta();
        send(200, { state, rulesMeta, report: spec.formatReport(), settings: readOnSpecConfig(options.projectDir) });
        return;
      }
      if (route === '/spec/verdicts' && req.method === 'POST') {
        const body = parse(specVerdictsSchema, await readBody(req, res));
        const state = spec.saveVerdicts({
          components: body.components,
          ...(body.widths ? { widths: body.widths } : {}),
          ...(body.replace !== undefined ? { replace: body.replace } : {}),
          ...(body.keep ? { keep: body.keep } : {}),
          ...(body.page ? { page: body.page } : {}),
          ...(body.lastCheckedAt ? { lastCheckedAt: body.lastCheckedAt } : {})
        });
        const rulesMeta = spec.listRulesMeta();
        send(200, { state, rulesMeta, report: spec.formatReport(), settings: readOnSpecConfig(options.projectDir) });
        return;
      }
      if (route === '/spec/excuse' && req.method === 'POST') {
        const body = parse(specExcuseBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const resExcuse = spec.excuse({
          componentId: body.componentId,
          reason: body.reason,
          role,
          ...(body.property ? { property: body.property } : {})
        });
        const rulesMeta = spec.listRulesMeta();
        send(200, {
          state: resExcuse.state,
          meta: resExcuse.meta,
          challenge: resExcuse.challenge,
          rulesMeta,
          report: spec.formatReport(),
          settings: readOnSpecConfig(options.projectDir)
        });
        return;
      }
      if (route === '/spec/update-rule' && req.method === 'POST') {
        const body = parse(specUpdateRuleBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const resUpdate = spec.updateRule({
          ...(body.componentId ? { componentId: body.componentId } : {}),
          ruleFile: body.ruleFile,
          markdown: body.markdown,
          role,
          ...(body.note ? { note: body.note } : {})
        });
        const rulesMeta = spec.listRulesMeta();
        send(200, {
          saved: resUpdate.saved,
          state: resUpdate.state,
          meta: resUpdate.meta,
          rulesMeta,
          report: spec.formatReport(),
          settings: readOnSpecConfig(options.projectDir)
        });
        return;
      }
      if (route === '/spec/reviewed' && req.method === 'POST') {
        const body = parse(specReviewedBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const resReviewed = spec.markRuleReviewed({
          ruleFile: body.ruleFile,
          role,
          ...(body.note ? { note: body.note } : {})
        });
        const rulesMeta = spec.listRulesMeta();
        send(200, {
          meta: resReviewed.meta,
          challenge: resReviewed.challenge,
          rulesMeta,
          report: spec.formatReport()
        });
        return;
      }
      if (route === '/spec/send-back' && req.method === 'POST') {
        const body = parse(specSendBackBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const resBack = spec.sendBack({
          componentId: body.componentId,
          ...(body.note ? { note: body.note } : {}),
          role
        });
        const rulesMeta = spec.listRulesMeta();
        send(200, {
          state: resBack.state,
          feedbackRef: resBack.feedbackRef,
          rulesMeta,
          report: spec.formatReport(),
          settings: readOnSpecConfig(options.projectDir)
        });
        return;
      }
      if (route === '/profile' && req.method === 'GET') {
        send(200, readUserProfile());
        return;
      }
      if (route === '/profile' && req.method === 'PUT') {
        const body = parse(profileBodySchema, await readBody(req, res));
        const saved = writeUserRole(body.role);
        send(200, { role: saved.role, saved: true });
        return;
      }
      if (route === '/spec/settings' && req.method === 'GET') {
        const partitioned = partitionTargetHookFiles(options.projectDir, projectAgents(options.projectDir), { kinds: ['gate'] });
        send(200, {
          ...readOnSpecConfig(options.projectDir),
          hooks: installedAgentHooks(options.projectDir, { kinds: ['gate'] }),
          hookFiles: partitioned.writable,
          ...(partitioned.unparseable.length ? { hookErrors: partitioned.unparseable.map(u => u.error) } : {})
        });
        return;
      }
      if (route === '/spec/settings' && req.method === 'PATCH') {
        const body = parse(onSpecConfigSchema, await readBody(req, res));
        let hookErrors: string[] = [];
        let effectiveBlockDone = body.blockDone;
        if (body.blockDone === true) {
          const installed = installAgentHooks(options.projectDir, projectAgents(options.projectDir), { kinds: ['gate'] });
          const errMessages = installed.results.filter(r => r.error).map(r => r.error!);
          const hooksAfter = installedAgentHooks(options.projectDir, { kinds: ['gate'] });
          if (hooksAfter.length === 0) {
            effectiveBlockDone = false;
            hookErrors = ['On spec gate: no agent hooks were added.', ...errMessages];
          } else {
            hookErrors = errMessages;
          }
        }
        const settings = writeOnSpecConfig(options.projectDir, {
          ...body,
          ...(effectiveBlockDone !== undefined ? { blockDone: effectiveBlockDone } : {})
        });
        const partitioned = partitionTargetHookFiles(options.projectDir, projectAgents(options.projectDir), { kinds: ['gate'] });
        send(200, {
          ...settings,
          hooks: installedAgentHooks(options.projectDir, { kinds: ['gate'] }),
          hookFiles: partitioned.writable,
          ...(hookErrors.length ? { hookErrors } : {})
        });
        return;
      }
      // Blink collateral detection (v0.9): server baseline, human-edit guard, and concise active summary
      if (route === '/blink/context' && req.method === 'GET') {
        send(200, getBlinkContext(options.projectDir, options.blinkOptions?.now));
        return;
      }
      if (route === '/blink/records' && req.method === 'GET') {
        send(200, getBlinkRecords(options.projectDir, options.blinkOptions?.now));
        return;
      }
      if (route === '/blink/context' && req.method === 'POST') {
        const body = parse(blinkContextPostRequestSchema, await readBody(req, res));
        const result = await evaluateBlinkContext(options.projectDir, body, options.blinkOptions);
        send(200, result);
        return;
      }
      if (route === '/blink/summary' && req.method === 'POST') {
        const body = parse(blinkSummarySchema, await readBody(req, res));
        writeBlinkSummary(options.projectDir, body);
        send(200, { saved: true });
        return;
      }
      // Push back: one Feedback item per side effect, however often and from however many tabs it is asked for
      if (route === '/blink/pushback' && req.method === 'POST') {
        const body = parse(pushBackRequestSchema, await readBody(req, res));
        const known = feedback.open().find(i => i.pushBack?.changeId === body.pushBack.changeId);
        if (known) { send(200, { item: known }); return; }
        const rel = (file: string) => relativeSource(options.projectDir, file);
        const item = feedback.add(pushBackNote({
          name: body.name,
          page: { ...body.page, ...(body.page.source ? { source: rel(body.page.source) } : {}) },
          target: { ...body.target, ...(body.target.source ? { source: { ...body.target.source, file: rel(body.target.source.file) } } : {}) },
          pushBack: { ...body.pushBack, ...(body.pushBack.file ? { file: rel(body.pushBack.file) } : {}) }
        }));
        send(201, { item });
        return;
      }
      // Figma import review (v0.8): status, questions, human answers, pending diff decisions & local overrides
      if (route === '/figma' && req.method === 'GET') {
        send(200, {
          status: figma.getStatus(),
          questions: figma.readQuestions().questions,
          pendingDiff: figma.readPendingDiff(),
          layers: figma.readLayers().layers,
          tokens: figma.readTokens().tokens,
          layerSizes: figma.layerSizes()
        });
        return;
      }
      if (route === '/figma/questions' && req.method === 'GET') {
        send(200, figma.readQuestions());
        return;
      }
      if (route === '/figma/answer' && req.method === 'POST') {
        if (!sameSecret(req.headers[BRIDGE_FIGMA_TOKEN_HEADER], figmaToken)) {
          throw new HttpError(403, 'Figma answers require the toolbar token.');
        }
        const body = parse(figmaAnswerBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const ans = figma.answerQuestion({
          questionId: body.questionId,
          optionId: body.optionId,
          ...(body.customValue !== undefined ? { customValue: body.customValue } : {}),
          ...(body.selector !== undefined ? { selector: body.selector } : {}),
          ...(body.component !== undefined ? { component: body.component } : {}),
          ...(body.file !== undefined ? { file: body.file } : {}),
          role
        });
        send(200, {
          ...ans,
          questions: figma.readQuestions().questions,
          status: figma.getStatus(),
          layerSizes: figma.layerSizes(),
          rulesMeta: spec.listRulesMeta(),
          report: spec.formatReport()
        });
        return;
      }
      if (route === '/figma/diff' && req.method === 'GET') {
        send(200, { pendingDiff: figma.readPendingDiff() });
        return;
      }
      if (route === '/figma/decide' && req.method === 'POST') {
        if (!sameSecret(req.headers[BRIDGE_FIGMA_TOKEN_HEADER], figmaToken)) {
          throw new HttpError(403, 'Figma diff decisions require the toolbar token.');
        }
        const body = parse(figmaDecideBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const decided = figma.decideDiff({
          ...(body.itemId !== undefined ? { itemId: body.itemId } : {}),
          ...(body.group !== undefined ? { group: body.group } : {}),
          action: body.action,
          ...(body.rematchTargetKey !== undefined ? { rematchTargetKey: body.rematchTargetKey } : {}),
          ...(body.confirmSwap !== undefined ? { confirmSwap: body.confirmSwap } : {}),
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
          role
        });
        send(200, {
          ...decided,
          status: figma.getStatus(),
          layerSizes: figma.layerSizes(),
          rulesMeta: spec.listRulesMeta(),
          report: spec.formatReport()
        });
        return;
      }
      if (route === '/figma/override' && req.method === 'POST') {
        if (!sameSecret(req.headers[BRIDGE_FIGMA_TOKEN_HEADER], figmaToken)) {
          throw new HttpError(403, 'Figma overrides require the toolbar token.');
        }
        const body = parse(figmaOverrideBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const override = figma.applyLocalOverride({
          ruleFile: body.ruleFile,
          part: body.part,
          property: body.property,
          localValue: body.localValue,
          reason: body.reason,
          role
        });
        send(200, {
          override,
          status: figma.getStatus(),
          rulesMeta: spec.listRulesMeta(),
          report: spec.formatReport()
        });
        return;
      }
      if (route === '/figma/change-match' && req.method === 'POST') {
        if (!sameSecret(req.headers[BRIDGE_FIGMA_TOKEN_HEADER], figmaToken)) {
          throw new HttpError(403, 'Figma match changes require the toolbar token.');
        }
        const body = parse(figmaChangeMatchBodySchema, await readBody(req, res));
        const role = body.role ?? readUserRole();
        const layer = figma.changeLayerMatch({
          layerKey: body.layerKey,
          ...(body.component !== undefined ? { component: body.component } : {}),
          ...(body.file !== undefined ? { file: body.file } : {}),
          ...(body.selector !== undefined ? { selector: body.selector } : {}),
          role
        });
        send(200, {
          layer,
          status: figma.getStatus(),
          rulesMeta: spec.listRulesMeta(),
          report: spec.formatReport()
        });
        return;
      }
      // Update checker (v0.7): works with ~/.luci/ even before project init
      const currentVersion = options.version || cliVersion();
      if (route === '/updates' && req.method === 'GET') {
        const status = await getUpdateStatus({
          currentVersion,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.entryFile ? { entryFile: options.entryFile } : {})
        });
        send(200, status);
        return;
      }
      if (route === '/updates/check' && req.method === 'POST') {
        const status = await getUpdateStatus({
          currentVersion,
          force: true,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.entryFile ? { entryFile: options.entryFile } : {})
        });
        send(200, status);
        return;
      }
      if (route === '/updates/settings' && req.method === 'PATCH') {
        const body = parse(updateSettingsBodySchema, await readBody(req, res));
        writeUpdatePreferences({
          ...(body.check !== undefined ? { check: body.check } : {}),
          ...(body.auto !== undefined ? { auto: body.auto } : {}),
          ...(body.dismissedVersion !== undefined ? { dismissedVersion: body.dismissedVersion } : {})
        });
        const status = await getUpdateStatus({
          currentVersion,
          cacheOnly: true,
          ...(options.entryFile ? { entryFile: options.entryFile } : {})
        });
        send(200, status);
        return;
      }
      // Updates start in the terminal: a page can't start one. The shape older toolbars and extensions show
      if (route === '/updates/apply' && req.method === 'POST') {
        send(200, { ok: false, command: `${PRODUCT.command} upgrade`, message: `Updates start in your terminal. Run \`${PRODUCT.command} upgrade\`.` });
        return;
      }
      throw new HttpError(404, 'Not found.');
    };

    handle().catch((err: unknown) => {
      const status = err instanceof HttpError
        ? err.status
        : err instanceof FeedbackError
          ? (/No feedback item/.test(err.message) ? 404 : 409)
          : err instanceof SpecError
            ? (/not found/i.test(err.message) ? 404 : 400)
            : err instanceof FigmaError
              ? (/not found|unknown question|unknown rule|no pending/i.test(err.message) ? 404 : 400)
              : err instanceof DesignError || err instanceof URIError
                ? 400
                : 500;
      const code = err instanceof FigmaError || err instanceof HttpError ? err.code : undefined;
      if (!res.headersSent) {
        send(status, {
          error: err instanceof Error ? err.message : String(err),
          ...(code ? { code } : {})
        });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        figmaToken,
        close: () => new Promise<void>(done => { server.closeAllConnections?.(); server.close(() => done()); })
      });
    });
  });
}
