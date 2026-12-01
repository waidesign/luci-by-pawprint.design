/**
 * Figma import schemas, validator, identity keys, and label sanitizer (v0.8, Brief 02).
 * Pure and browser-safe: no Node imports, never executes input, and never stores layer text.
 */
import { z } from 'zod';
import { ruleMetaSchema } from '../capture/spec.js';
import { REVIEWER_ROLES } from '../feedback/schema.js';
import { fail, ok, type ParseResult } from '../result.js';

export const FIGMA_MAX_PAYLOAD_BYTES = 1_000_000;
export const FIGMA_MAX_NODES = 2000;
export const FIGMA_MAX_VARIABLES = 500;
export const FIGMA_MAX_ALIAS_DEPTH = 16;
export const FIGMA_KNOWN_SCRIPT_VERSIONS = ['1'] as const;
export const FIGMA_ERROR_CODES = {
  SWAP_CONFIRM_REQUIRED: 'FIGMA_SWAP_CONFIRM_REQUIRED'
} as const;
export const FIGMA_MISSING_USE_FIGMA_MESSAGE =
  "Luci needs Figma's use_figma tool to import with Figma IDs. It's on Figma's remote MCP server. Nothing was imported.";

export const FIGMA_NODE_TYPES = [
  'FRAME',
  'GROUP',
  'SECTION',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
  'TEXT',
  'RECTANGLE',
  'ELLIPSE',
  'VECTOR',
  'LINE',
  'BOOLEAN_OPERATION',
  'OTHER'
] as const;
export type FigmaNodeType = (typeof FIGMA_NODE_TYPES)[number];

export const FIGMA_VARIABLE_TYPES = ['COLOR', 'FLOAT', 'STRING', 'BOOLEAN'] as const;
export type FigmaVariableType = (typeof FIGMA_VARIABLE_TYPES)[number];

const finiteDim = z.number().finite().min(-100_000).max(100_000);
const nonNegDim = z.number().finite().min(0).max(100_000);
const channel01 = z.number().finite().min(0).max(1);

export const figmaRgbaSchema = z.object({
  r: channel01,
  g: channel01,
  b: channel01,
  a: channel01.default(1)
}).strict();
export type FigmaRgba = z.infer<typeof figmaRgbaSchema>;

export const figmaPaintSchema = z.object({
  type: z.enum(['SOLID', 'GRADIENT_LINEAR', 'GRADIENT_RADIAL', 'IMAGE', 'OTHER']),
  visible: z.boolean().optional(),
  opacity: channel01.optional(),
  color: figmaRgbaSchema.optional()
}).strict();
export type FigmaPaint = z.infer<typeof figmaPaintSchema>;

export const figmaEffectSchema = z.object({
  type: z.enum(['DROP_SHADOW', 'INNER_SHADOW', 'LAYER_BLUR', 'BACKGROUND_BLUR', 'OTHER']),
  visible: z.boolean().optional(),
  color: figmaRgbaSchema.optional(),
  offset: z.object({ x: finiteDim, y: finiteDim }).strict().optional(),
  radius: nonNegDim.optional(),
  spread: finiteDim.optional()
}).strict();
export type FigmaEffect = z.infer<typeof figmaEffectSchema>;

export const figmaNodeIdRe = /^I?\d+:\d+(?:;\d+:\d+)*$/;
export const figmaFrameIdRe = /^\d+[:-]\d+$/;
export const figmaFileKeyRe = /^[0-9a-zA-Z]{22,128}$/;
export const figmaVariableIdRe = /^VariableID:[\w:/-]+$/;
export const figmaHexKeyRe = /^[0-9a-fA-F]{40}$/;

/** Normalize "10-1" from a Figma URL into canonical "10:1". */
export function normalizeFrameNodeId(raw: string): string {
  const trimmed = raw.trim();
  return /^\d+-\d+$/.test(trimmed) ? trimmed.replace('-', ':') : trimmed;
}

/** Remove control chars, bidi overrides, backticks, pipes, brackets, newlines and leading markdown markers so Figma labels stay harmless text labels. */
export function sanitizeFigmaLabel(raw: string, maxLen = 120): string {
  const cleaned = raw
    .replace(/[\r\n\0\u0001-\u001f\u007f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/[`|<>\[\]]/g, ' ')
    .replace(/^[#>*+-]+(?:\s+|$)/g, '')
    .replace(/^#+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'item').slice(0, maxLen);
}

/** Sanitise and wrap an untrusted Figma string in quotes before placing it in markdown or tool output. */
export function quoteFigmaText(raw: string, maxLen = 120): string {
  return JSON.stringify(sanitizeFigmaLabel(raw, maxLen));
}

export const figmaNodeSchema = z.object({
  id: z.string().regex(figmaNodeIdRe, 'Expected Figma node ID like 30:9 or I30:25;30:9'),
  parentId: z.string().regex(figmaNodeIdRe).optional(),
  name: z.string().min(1).max(200),
  type: z.enum(FIGMA_NODE_TYPES),
  component: z.object({
    key: z.string().regex(figmaHexKeyRe).optional(),
    id: z.string().regex(figmaNodeIdRe).optional(),
    name: z.string().min(1).max(200),
    remote: z.boolean(),
    setName: z.string().min(1).max(200).optional(),
    variant: z.record(z.string().max(120), z.string().max(120)).optional()
  }).strict().optional(),
  detachedFrom: z.union([
    z.object({ type: z.literal('local'), componentId: z.string().regex(figmaNodeIdRe) }).strict(),
    z.object({ type: z.literal('library'), componentKey: z.string().regex(figmaHexKeyRe) }).strict()
  ]).optional(),
  codeConnect: z.object({
    componentName: z.string().min(1).max(200),
    source: z.string().min(1).max(500),
    label: z.string().min(1).max(120).optional()
  }).strict().optional(),
  textStyle: z.object({
    id: z.string().min(1).max(160),
    key: z.string().regex(figmaHexKeyRe).optional(),
    name: z.string().min(1).max(200)
  }).strict().optional(),
  size: z.object({
    width: nonNegDim,
    height: nonNegDim,
    sizingH: z.enum(['FIXED', 'HUG', 'FILL']).optional(),
    sizingV: z.enum(['FIXED', 'HUG', 'FILL']).optional()
  }).strict().optional(),
  layout: z.object({
    mode: z.enum(['NONE', 'HORIZONTAL', 'VERTICAL', 'GRID']),
    gap: nonNegDim.optional(),
    padding: z.tuple([nonNegDim, nonNegDim, nonNegDim, nonNegDim]).optional(),
    primaryAlign: z.string().max(40).optional(),
    counterAlign: z.string().max(40).optional(),
    wrap: z.boolean().optional()
  }).strict().optional(),
  style: z.object({
    fills: z.array(figmaPaintSchema).max(16).optional(),
    strokes: z.array(figmaPaintSchema).max(16).optional(),
    strokeWeight: nonNegDim.optional(),
    radius: z.tuple([nonNegDim, nonNegDim, nonNegDim, nonNegDim]).optional(),
    opacity: channel01.optional(),
    effects: z.array(figmaEffectSchema).max(16).optional()
  }).strict().optional(),
  text: z.object({
    fontFamily: z.string().min(1).max(200).optional(),
    fontStyle: z.string().min(1).max(120).optional(),
    fontWeight: z.number().finite().min(1).max(1000).optional(),
    fontSize: nonNegDim.optional(),
    lineHeight: z.object({
      unit: z.enum(['PIXELS', 'PERCENT', 'AUTO']),
      value: nonNegDim.optional()
    }).strict().optional(),
    letterSpacing: z.object({
      unit: z.enum(['PIXELS', 'PERCENT']),
      value: finiteDim
    }).strict().optional(),
    textCase: z.string().max(40).optional(),
    decoration: z.string().max(40).optional(),
    textAlign: z.enum(['LEFT', 'CENTER', 'RIGHT', 'JUSTIFIED']).optional()
  }).strict().optional(),
  bound: z.record(z.string().max(80), z.array(z.string().regex(figmaVariableIdRe)).max(16)).optional()
}).strict();
export type FigmaNode = z.infer<typeof figmaNodeSchema>;

export const figmaVariableSchema = z.object({
  id: z.string().regex(figmaVariableIdRe),
  key: z.string().regex(figmaHexKeyRe).optional(),
  name: z.string().min(1).max(200),
  collection: z.string().min(1).max(200),
  mode: z.string().min(1).max(120),
  otherModes: z.array(z.string().min(1).max(120)).max(32).optional(),
  type: z.enum(FIGMA_VARIABLE_TYPES),
  remote: z.boolean(),
  value: z.union([
    z.number().finite(),
    z.string().max(500),
    z.boolean(),
    figmaRgbaSchema,
    z.object({ aliasOf: z.string().regex(figmaVariableIdRe) }).strict()
  ]),
  codeSyntax: z.object({ WEB: z.string().max(200).optional() }).strict().optional(),
  scopes: z.array(z.string().max(80)).max(32).optional()
}).strict();
export type FigmaVariable = z.infer<typeof figmaVariableSchema>;

export const figmaImportPayloadSchema = z.object({
  figma: z.object({
    fileKey: z.string().regex(figmaFileKeyRe, 'Expected a Figma file key'),
    frameNodeId: z.string().regex(figmaFrameIdRe, 'Expected a frame node ID like 10:1'),
    fileLabel: z.string().min(1).max(120).optional(),
    frameUrl: z.string().min(1).max(500).refine(
      u => u.startsWith('https://www.figma.com/design/'),
      'frameUrl must start with https://www.figma.com/design/'
    ).optional()
  }).strict(),
  read: z.object({
    script: z.enum(FIGMA_KNOWN_SCRIPT_VERSIONS),
    tools: z.array(z.string().min(1).max(80)).min(1).max(20)
  }).strict(),
  nodes: z.array(figmaNodeSchema).min(1).max(FIGMA_MAX_NODES),
  variables: z.array(figmaVariableSchema).max(FIGMA_MAX_VARIABLES),
  existingVariableIds: z.array(z.string().regex(figmaVariableIdRe)).max(5000).optional(),
  missingVariableIds: z.array(z.string().regex(figmaVariableIdRe)).max(FIGMA_MAX_VARIABLES).optional()
}).strict();
export type FigmaImportPayload = z.infer<typeof figmaImportPayloadSchema>;

/** Identity key for a Figma layer (remote component key wins; otherwise scoped to fileKey + node/component ID). */
export function layerIdentityKey(fileKey: string, node: Pick<FigmaNode, 'id' | 'component'>): string {
  if (node.component?.remote && node.component.key) {
    return `component:${node.component.key}`;
  }
  if (node.component?.id && !node.component.remote) {
    return `node:${fileKey}:${node.component.id}`;
  }
  return `node:${fileKey}:${node.id}`;
}

/** Identity key for a Figma variable (`varkey:<key>` for library vars, `var:<fileKey>:<id>` for local vars). */
export function tokenIdentityKey(fileKey: string, variable: Pick<FigmaVariable, 'id' | 'key' | 'remote'>): string {
  if (variable.remote && variable.key) {
    return `varkey:${variable.key}`;
  }
  return `var:${fileKey}:${variable.id}`;
}

/** Deep link to a Figma node (`https://www.figma.com/design/<fileKey>?node-id=<dash-id>`). */
export function figmaNodeUrl(fileKey: string, nodeId: string): string {
  const dashId = nodeId.replace(/^I/, '').split(';')[0]!.replace(/:/g, '-');
  return `https://www.figma.com/design/${fileKey}?node-id=${dashId}`;
}

/**
 * Validate a raw Figma import payload thoroughly:
 * - Size limit (<= 1 MB), strict Zod schema, known script & use_figma tool requirement
 * - Referential integrity (every parentId, bound VariableID, and aliasOf target exists)
 * - Alias cycle rejection and depth cap (<= 16)
 * - Single matching root frame node
 */
export function validateFigmaPayload(raw: unknown): ParseResult<FigmaImportPayload> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > FIGMA_MAX_PAYLOAD_BYTES) {
      return fail(`Figma payload exceeds ${FIGMA_MAX_PAYLOAD_BYTES} bytes limit. Nothing was written.`);
    }
    try {
      obj = JSON.parse(raw);
    } catch (e) {
      return fail(`Invalid Figma JSON payload: ${e instanceof Error ? e.message : String(e)}. Nothing was written.`);
    }
  } else {
    try {
      const jsonSize = JSON.stringify(raw)?.length ?? 0;
      if (jsonSize > FIGMA_MAX_PAYLOAD_BYTES) {
        return fail(`Figma payload exceeds ${FIGMA_MAX_PAYLOAD_BYTES} bytes limit. Nothing was written.`);
      }
    } catch {
      return fail('Figma payload could not be serialized cleanly. Nothing was written.');
    }
  }

  const parsed = figmaImportPayloadSchema.safeParse(obj);
  if (!parsed.success) {
    return fail(`Figma import payload is invalid:\n${z.prettifyError(parsed.error)}\nNothing was written.`);
  }

  const data: FigmaImportPayload = {
    ...parsed.data,
    figma: {
      ...parsed.data.figma,
      frameNodeId: normalizeFrameNodeId(parsed.data.figma.frameNodeId)
    }
  };

  if (!data.read.tools.includes('use_figma')) {
    return fail(`${FIGMA_MISSING_USE_FIGMA_MESSAGE} Nothing was written.`);
  }

  const nodeById = new Map<string, FigmaNode>();
  for (const n of data.nodes) {
    if (nodeById.has(n.id)) {
      return fail(`Duplicate node ID "${n.id}" in Figma payload. Nothing was written.`);
    }
    nodeById.set(n.id, n);
  }

  const roots = data.nodes.filter(n => n.id === data.figma.frameNodeId);
  if (roots.length !== 1) {
    return fail(`Expected exactly one root node matching frameNodeId "${data.figma.frameNodeId}". Nothing was written.`);
  }
  if (roots[0]!.parentId && nodeById.has(roots[0]!.parentId)) {
    return fail(`Root frame node "${data.figma.frameNodeId}" must not have a parent inside the frame. Nothing was written.`);
  }

  const varById = new Map<string, FigmaVariable>();
  for (const v of data.variables) {
    if (varById.has(v.id)) {
      return fail(`Duplicate variable ID "${v.id}" in Figma payload. Nothing was written.`);
    }
    varById.set(v.id, v);
  }

  for (const n of data.nodes) {
    if (n.id !== data.figma.frameNodeId && (!n.parentId || !nodeById.has(n.parentId))) {
      return fail(`Node "${n.id}" references missing parentId "${n.parentId ?? '(none)'}". Nothing was written.`);
    }
    if (n.bound) {
      for (const [field, ids] of Object.entries(n.bound)) {
        for (const id of ids) {
          if (!varById.has(id)) {
            return fail(`Node "${n.id}" field "${field}" binds missing variable "${id}". Nothing was written.`);
          }
        }
      }
    }
  }

  // Check parent cycles in O(n) using Map lookup + memoized acyclic nodes
  const safeNodes = new Set<string>();
  for (const n of data.nodes) {
    const seen = new Set<string>();
    let curr: string | undefined = n.id;
    while (curr && !safeNodes.has(curr)) {
      if (seen.has(curr)) {
        return fail(`Node parent cycle detected at "${curr}". Nothing was written.`);
      }
      seen.add(curr);
      const node = nodeById.get(curr);
      curr = node && node.id !== data.figma.frameNodeId ? node.parentId : undefined;
    }
    for (const id of seen) safeNodes.add(id);
  }

  // Check variable alias targets, cycles, and depth <= 16
  for (const v of data.variables) {
    const seen = new Set<string>([v.id]);
    let val = v.value;
    let depth = 0;
    while (typeof val === 'object' && val !== null && 'aliasOf' in val) {
      depth++;
      if (depth > FIGMA_MAX_ALIAS_DEPTH) {
        return fail(`Variable alias chain for "${v.id}" exceeds ${FIGMA_MAX_ALIAS_DEPTH} steps. Nothing was written.`);
      }
      const nextId = val.aliasOf;
      if (seen.has(nextId)) {
        return fail(`Variable alias cycle detected involving "${nextId}". Nothing was written.`);
      }
      seen.add(nextId);
      const target = varById.get(nextId);
      if (!target) {
        return fail(`Variable "${v.id}" aliases missing variable "${nextId}". Nothing was written.`);
      }
      val = target.value;
    }
  }

  return ok(data);
}

// --- Storage schemas (.luci/figma/* and .luci/local/figma-*) ---

export const FIGMA_LAYER_STATUSES = ['matched', 'unmatched', 'waiting-for-build', 'skipped', 'orphaned'] as const;
export type FigmaLayerStatus = (typeof FIGMA_LAYER_STATUSES)[number];

export const FIGMA_MATCH_HOW = ['code-connect', 'name', 'asked', 'rematched'] as const;
export type FigmaMatchHow = (typeof FIGMA_MATCH_HOW)[number];

export const figmaLayerOverrideSchema = z.object({
  part: z.string().min(1).max(120),
  property: z.string().min(1).max(120),
  figmaValue: z.string().max(500),
  localValue: z.string().max(500),
  reason: z.string().trim().min(1).max(1000),
  role: z.enum(REVIEWER_ROLES),
  at: z.iso.datetime()
}).strict();
export type FigmaLayerOverride = z.infer<typeof figmaLayerOverrideSchema>;

export const figmaLayerEntrySchema = z.object({
  kind: z.enum(['component', 'node']),
  fileKey: z.string().regex(figmaFileKeyRe),
  nodeId: z.string().regex(figmaNodeIdRe),
  componentKey: z.string().regex(figmaHexKeyRe).optional(),
  frame: z.string().regex(figmaFrameIdRe),
  label: z.string().min(1).max(200),
  labelHistory: z.array(z.string().max(200)).max(50),
  group: z.string().max(120).optional(),
  signature: z.string().max(500).optional(),
  status: z.enum(FIGMA_LAYER_STATUSES),
  preOrphanStatus: z.enum(['matched', 'unmatched', 'waiting-for-build', 'skipped']).optional(),
  match: z.object({
    how: z.enum(FIGMA_MATCH_HOW),
    code: z.object({
      component: z.string().min(1).max(200).optional(),
      file: z.string().max(400).optional(),
      selector: z.string().max(500).optional()
    }).strict().refine(v => Boolean(v.component || v.selector), {
      message: 'Matched code requires a component name or CSS selector.'
    }).optional(),
    rule: z.string().min(1).max(260),
    variant: z.string().max(120).optional(),
    confirmedByRole: z.enum(REVIEWER_ROLES),
    confirmedAt: z.iso.datetime()
  }).strict().optional(),
  overrides: z.array(figmaLayerOverrideSchema).max(200)
}).strict();
export type FigmaLayerEntry = z.infer<typeof figmaLayerEntrySchema>;

export const figmaRemovedRuleSchema = z.object({
  ruleFile: z.string().min(1).max(260),
  fileKey: z.string().regex(figmaFileKeyRe),
  frame: z.string().regex(figmaFrameIdRe),
  label: z.string().min(1).max(200),
  layers: z.array(figmaLayerEntrySchema).min(1).max(200),
  keptRemoved: z.boolean().optional(),
  figmaFingerprint: z.string().max(4000).optional(),
  previousMeta: ruleMetaSchema.optional()
}).strict();
export type FigmaRemovedRule = z.infer<typeof figmaRemovedRuleSchema>;

export const figmaLayersFileSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), z.object({
    label: z.string().min(1).max(120),
    frames: z.record(z.string(), z.object({
      label: z.string().min(1).max(120),
      importedAt: z.iso.datetime(),
      sectionRule: z.string().max(260).optional()
    }).strict())
  }).strict()),
  layers: z.record(z.string(), figmaLayerEntrySchema),
  removed: z.record(z.string(), figmaRemovedRuleSchema).optional()
}).strict();
export type FigmaLayersFile = z.infer<typeof figmaLayersFileSchema>;

export const FIGMA_TOKEN_STATUSES = ['mapped', 'unclear', 'new-pending', 'skipped', 'orphaned'] as const;
export type FigmaTokenStatus = (typeof FIGMA_TOKEN_STATUSES)[number];

export const FIGMA_TOKEN_HOW = ['code-syntax', 'name-and-value', 'asked', 'new-token'] as const;
export type FigmaTokenHow = (typeof FIGMA_TOKEN_HOW)[number];

export const figmaTokenOverrideSchema = z.object({
  figmaValue: z.string().max(500),
  localValue: z.string().max(500),
  reason: z.string().trim().min(1).max(1000),
  role: z.enum(REVIEWER_ROLES),
  at: z.iso.datetime()
}).strict();
export type FigmaTokenOverride = z.infer<typeof figmaTokenOverrideSchema>;

export const figmaTokenEntrySchema = z.object({
  id: z.string().regex(figmaVariableIdRe),
  key: z.string().regex(figmaHexKeyRe).optional(),
  fileKey: z.string().regex(figmaFileKeyRe),
  remote: z.boolean(),
  label: z.string().min(1).max(200),
  labelHistory: z.array(z.string().max(200)).max(50),
  collection: z.string().min(1).max(200),
  mode: z.string().min(1).max(120),
  otherModes: z.array(z.string().min(1).max(120)).max(32).optional(),
  type: z.enum(FIGMA_VARIABLE_TYPES),
  value: z.string().max(500),
  aliasOf: z.object({
    id: z.string().regex(figmaVariableIdRe),
    label: z.string().min(1).max(200),
    value: z.string().max(500)
  }).strict().nullable(),
  code: z.object({
    token: z.string().regex(/^--[\w-]+$/).nullable(),
    how: z.enum(FIGMA_TOKEN_HOW),
    confirmedByRole: z.enum(REVIEWER_ROLES).optional(),
    confirmedAt: z.iso.datetime().optional()
  }).strict().optional(),
  override: figmaTokenOverrideSchema.optional(),
  status: z.enum(FIGMA_TOKEN_STATUSES),
  preOrphanStatus: z.enum(['mapped', 'unclear', 'new-pending', 'skipped']).optional()
}).strict();
export type FigmaTokenEntry = z.infer<typeof figmaTokenEntrySchema>;

export const figmaTokensFileSchema = z.object({
  version: z.literal(1),
  tokens: z.record(z.string(), figmaTokenEntrySchema)
}).strict();
export type FigmaTokensFile = z.infer<typeof figmaTokensFileSchema>;

export const figmaImportSnapshotSchema = z.object({
  version: z.literal(1),
  fileKey: z.string().regex(figmaFileKeyRe),
  frameNodeId: z.string().regex(figmaFrameIdRe),
  fileLabel: z.string().min(1).max(120),
  frameLabel: z.string().min(1).max(120),
  importedAt: z.iso.datetime(),
  payload: figmaImportPayloadSchema
}).strict();
export type FigmaImportSnapshot = z.infer<typeof figmaImportSnapshotSchema>;

export const FIGMA_QUESTION_KINDS = [
  'layer-match',
  'group-frames',
  'duplicate-file',
  'orphan-layer',
  'orphan-token',
  'token-map',
  'font-weight-table',
  'field-mismatch',
  'new-token',
  'code-moved',
  'code-renamed'
] as const;
export type FigmaQuestionKind = (typeof FIGMA_QUESTION_KINDS)[number];

export const figmaQuestionOptionSchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(240),
  detail: z.string().max(400).optional(),
  score: z.number().optional(),
  value: z.string().max(400).optional()
}).strict();
export type FigmaQuestionOption = z.infer<typeof figmaQuestionOptionSchema>;

export const figmaQuestionSchema = z.object({
  id: z.string().min(1).max(240),
  kind: z.enum(FIGMA_QUESTION_KINDS),
  fileKey: z.string().regex(figmaFileKeyRe),
  frameNodeId: z.string().regex(figmaFrameIdRe),
  targetId: z.string().min(1).max(240),
  prompt: z.string().min(1).max(600),
  options: z.array(figmaQuestionOptionSchema).max(20),
  allowCustomInput: z.boolean().optional(),
  allowPointOnPage: z.boolean().optional(),
  createdAt: z.iso.datetime()
}).strict();
export type FigmaQuestion = z.infer<typeof figmaQuestionSchema>;

export const figmaQuestionsFileSchema = z.object({
  version: z.literal(1),
  questions: z.array(figmaQuestionSchema).max(500)
}).strict();
export type FigmaQuestionsFile = z.infer<typeof figmaQuestionsFileSchema>;

export const FIGMA_DIFF_GROUPS = [
  'tokens-changed',
  'components-changed',
  'renamed',
  'back-in-figma',
  'removed-in-luci',
  'needs-match',
  'new-in-figma',
  'code-moved',
  'local-overrides'
] as const;
export type FigmaDiffGroup = (typeof FIGMA_DIFF_GROUPS)[number];

export const figmaDiffItemSchema = z.object({
  id: z.string().min(1).max(240),
  group: z.enum(FIGMA_DIFF_GROUPS),
  title: z.string().min(1).max(300),
  detail: z.string().max(1000),
  targetKey: z.string().min(1).max(260),
  ruleFile: z.string().max(260).optional(),
  property: z.string().max(120).optional(),
  part: z.string().max(120).optional(),
  before: z.string().max(500).optional(),
  after: z.string().max(500).optional(),
  affectedComponents: z.array(z.string().max(260)).max(200).optional(),
  suggestions: z.array(figmaQuestionOptionSchema).max(5).optional(),
  decision: z.enum(['pending', 'accepted', 'rejected', 'kept-override', 'used-figma', 'rematched', 'removed', 'manual', 'restored', 'kept-removed']).default('pending'),
  reason: z.string().max(1000).optional()
}).strict();
export type FigmaDiffItem = z.infer<typeof figmaDiffItemSchema>;

export const figmaPendingDiffSchema = z.object({
  version: z.literal(1),
  fileKey: z.string().regex(figmaFileKeyRe),
  frameNodeId: z.string().regex(figmaFrameIdRe),
  importedAt: z.iso.datetime(),
  snapshot: figmaImportSnapshotSchema,
  items: z.array(figmaDiffItemSchema).max(500)
}).strict();
export type FigmaPendingDiff = z.infer<typeof figmaPendingDiffSchema>;

export interface FigmaLayerSizeHint {
  label: string;
  sizes: { width: number; height: number }[];
}

/** Normalize component / layer names for structural and first-match comparison ("Stat Card" === "StatCard" === "stat-card"). */
export function normalizeComponentName(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** Deterministic structural signature of a node subtree (child types, normalized labels, depth, layout direction). */
export function computeStructureSignature(nodes: readonly FigmaNode[], rootId: string): string {
  const byParent = new Map<string, FigmaNode[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    const list = byParent.get(n.parentId) ?? [];
    list.push(n);
    byParent.set(n.parentId, list);
  }
  const byId = new Map(nodes.map(n => [n.id, n]));
  const root = byId.get(rootId);
  if (!root) return '';

  const tokens: string[] = [];
  const walk = (n: FigmaNode, depth: number) => {
    if (depth > 4) return;
    const dir = n.layout?.mode ?? 'NONE';
    const label = normalizeComponentName(sanitizeFigmaLabel(n.name));
    tokens.push(`${depth}:${n.type}:${dir}:${label}`);
    for (const child of byParent.get(n.id) ?? []) {
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return tokens.join('|').slice(0, 480);
}
